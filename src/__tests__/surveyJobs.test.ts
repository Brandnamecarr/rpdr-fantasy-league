import { Request, Response } from 'express';
import prisma from '../db/prisma.client';
import { computeFanSurvey } from '../services/leagueOps.service';
import { findSeasonId } from '../util/relations/resolve';
import {
    runDueSurveyJobs, recoverStuckJobs, computeSurveyNow, listSurveyJobs, rerunSurveyJob, cancelSurveyJob,
    closeSurveyJobNow, MAX_ATTEMPTS, RETRY_STEP_MS, STUCK_AFTER_MS,
} from '../services/surveyJob.service';
import * as surveyJobController from '../controllers/surveyJob.controller';

// Doc: #111: each fan survey's scoring job. A small in-memory SurveyJob table stands in for Prisma, so claims
// Doc: and state changes behave like the real conditional updates (WHERE id = ? AND status = ?).

type Status = 'WAITING' | 'RUNNING' | 'DONE' | 'NO_RESPONSES' | 'FAILED' | 'CANCELLED';
interface Job {
    id: number; surveyId: number; status: Status; scheduledFor: Date; startedAt: Date | null; finishedAt: Date | null;
    attempts: number; result: unknown; error: string | null;
}
type Where = { id?: number; surveyId?: number; status?: Status | { in?: Status[]; not?: Status; notIn?: Status[] }; scheduledFor?: { lte: Date }; startedAt?: { lt: Date } };

let jobs: Job[] = [];
const SURVEY = { id: 50, episode: 3, endDate: new Date('2026-12-12T00:00:00Z'), seasonRecord: { franchise: 'USA', season: 19 } };

const matches = (j: Job, w: Where = {}) => {
    if (w.id !== undefined && j.id !== w.id) return false;
    if (w.surveyId !== undefined && j.surveyId !== w.surveyId) return false;
    if (typeof w.status === 'string' && j.status !== w.status) return false;
    if (typeof w.status === 'object') {
        if (w.status.in && !w.status.in.includes(j.status)) return false;
        if (w.status.not && j.status === w.status.not) return false;
        if (w.status.notIn && w.status.notIn.includes(j.status)) return false;
    }
    if (w.scheduledFor && !(j.scheduledFor <= w.scheduledFor.lte)) return false;
    if (w.startedAt && !(j.startedAt && j.startedAt < w.startedAt.lt)) return false;
    return true;
};
const apply = (j: Job, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'increment' in v) (j as unknown as Record<string, number>)[k] += (v as { increment: number }).increment;
        else (j as unknown as Record<string, unknown>)[k] = v;
    }
};
const withSurvey = (j: Job) => ({ ...j, survey: { episode: SURVEY.episode, seasonRecord: SURVEY.seasonRecord } });

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        surveyJob: {
            findMany: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), updateMany: jest.fn(), upsert: jest.fn(),
        },
        fanSurvey: { findUnique: jest.fn(), updateMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/leagueOps.service', () => ({ computeFanSurvey: jest.fn() }));
jest.mock('../util/relations/resolve', () => ({ findSeasonId: jest.fn() }));

type M = jest.Mock;
const db = prisma as unknown as {
    $transaction: M;
    surveyJob: Record<'findMany' | 'findUnique' | 'findUniqueOrThrow' | 'updateMany' | 'upsert', M>;
    fanSurvey: Record<'findUnique' | 'updateMany', M>;
};
const compute = computeFanSurvey as M;

const job = (over: Partial<Job> = {}): Job => ({
    id: 1, surveyId: SURVEY.id, status: 'WAITING', scheduledFor: new Date(Date.now() - 1000), startedAt: null,
    finishedAt: null, attempts: 0, result: null, error: null, ...over,
});
const only = () => jobs[0];

beforeEach(() => {
    jest.clearAllMocks();
    jobs = [];
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
    db.surveyJob.findMany.mockImplementation(async ({ where }: { where?: Where } = {}) => jobs.filter(j => matches(j, where)).map(withSurvey));
    db.surveyJob.findUnique.mockImplementation(async ({ where }: { where: Where }) => {
        const j = jobs.find(x => matches(x, where));
        return j ? withSurvey(j) : null;
    });
    db.surveyJob.findUniqueOrThrow.mockImplementation(async ({ where }: { where: Where }) => {
        const j = jobs.find(x => matches(x, where));
        if (!j) throw new Error('not found');
        return withSurvey(j);
    });
    db.surveyJob.updateMany.mockImplementation(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const hit = jobs.filter(j => matches(j, where));
        hit.forEach(j => apply(j, data));
        return { count: hit.length };
    });
    db.surveyJob.upsert.mockImplementation(async ({ where, create }: { where: Where; create: Partial<Job> }) => {
        const existing = jobs.find(j => matches(j, where));
        if (existing) return existing;
        const created = job({ id: 99, ...create });
        jobs.push(created);
        return created;
    });
    db.fanSurvey.updateMany.mockResolvedValue({ count: 1 });
    (findSeasonId as M).mockResolvedValue(7);
    compute.mockResolvedValue({ status: 'computed', rosters: [{}, {}] });
});

describe('the scheduler runs due jobs (#111)', () => {
    it('claims a due WAITING job, scores it and records DONE with the result', async () => {
        jobs = [job()];

        expect(await runDueSurveyJobs()).toBe(1);

        expect(compute).toHaveBeenCalledWith('USA', 19, 3, undefined);
        expect(only()).toMatchObject({ status: 'DONE', attempts: 1, error: null, result: { status: 'computed', rostersUpdated: 2, trigger: 'scheduler' } });
        expect(only().startedAt).toBeInstanceOf(Date);
        expect(only().finishedAt).toBeInstanceOf(Date);
    });

    it('leaves jobs that are not due yet, and jobs in other states, alone', async () => {
        jobs = [
            job({ id: 1, scheduledFor: new Date(Date.now() + 60_000) }),
            job({ id: 2, status: 'CANCELLED' }),
            job({ id: 3, status: 'DONE' }),
            job({ id: 4, status: 'FAILED' }),
        ];

        expect(await runDueSurveyJobs()).toBe(0);
        expect(compute).not.toHaveBeenCalled();
    });

    it('runs a job once when two runners find it due at the same time', async () => {
        jobs = [job()];

        const [a, b] = await Promise.all([runDueSurveyJobs(), runDueSurveyJobs()]);

        expect(a + b).toBe(1);
        expect(compute).toHaveBeenCalledTimes(1);
        expect(only().attempts).toBe(1);
    });

    it.each([
        ['already_computed', 'DONE', null],
        ['no_responses', 'NO_RESPONSES', null],
        ['no_rosters', 'FAILED', 'The season has no rosters to score.'],
        ['bracket_not_found', 'FAILED', 'The bracket was not found.'],
    ])('maps %s to %s', async (result, status, error) => {
        jobs = [job()];
        compute.mockResolvedValue({ status: result });

        await runDueSurveyJobs();

        expect(only()).toMatchObject({ status, error, result: { status: result, trigger: 'scheduler' } });
    });

    it('a NO_RESPONSES job is not picked up again on the next tick', async () => {
        jobs = [job()];
        compute.mockResolvedValue({ status: 'no_responses' });

        await runDueSurveyJobs();
        await runDueSurveyJobs();

        expect(compute).toHaveBeenCalledTimes(1);
    });
});

describe('retries (#111)', () => {
    it('a thrown error sends the job back to WAITING, due after a delay that grows with attempts', async () => {
        jobs = [job()];
        compute.mockRejectedValue(new Error('connection reset'));
        const before = Date.now();

        await runDueSurveyJobs();

        expect(only()).toMatchObject({ status: 'WAITING', attempts: 1, error: 'connection reset' });
        expect(only().scheduledFor.getTime()).toBeGreaterThanOrEqual(before + RETRY_STEP_MS);
    });

    it(`is FAILED with the error after ${MAX_ATTEMPTS} failed attempts, and not run again`, async () => {
        jobs = [job()];
        compute.mockRejectedValue(new Error('connection reset'));

        for (let i = 0; i < MAX_ATTEMPTS; i++) {
            only().scheduledFor = new Date(Date.now() - 1000);
            await runDueSurveyJobs();
        }

        expect(only()).toMatchObject({ status: 'FAILED', attempts: MAX_ATTEMPTS, error: 'connection reset' });
        expect(only().finishedAt).toBeInstanceOf(Date);
        await runDueSurveyJobs();
        expect(compute).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    });

    it('a job stuck RUNNING past the limit counts as a failed attempt and runs again', async () => {
        const now = new Date();
        jobs = [job({ status: 'RUNNING', attempts: 1, startedAt: new Date(now.getTime() - STUCK_AFTER_MS - 1000) })];

        expect(await recoverStuckJobs(now)).toBe(1);

        expect(only()).toMatchObject({ status: 'WAITING', attempts: 1 });
        expect(only().error).toMatch(/cut off/);
    });

    it('a stuck job that has used every attempt is FAILED', async () => {
        const now = new Date();
        jobs = [job({ status: 'RUNNING', attempts: MAX_ATTEMPTS, startedAt: new Date(now.getTime() - STUCK_AFTER_MS - 1000) })];

        await recoverStuckJobs(now);

        expect(only().status).toBe('FAILED');
    });

    it('leaves a job that has only just started RUNNING alone', async () => {
        const now = new Date();
        jobs = [job({ status: 'RUNNING', attempts: 1, startedAt: new Date(now.getTime() - 60_000) })];

        expect(await recoverStuckJobs(now)).toBe(0);
        expect(only().status).toBe('RUNNING');
    });
});

describe('the manual compute route goes through the job (#111)', () => {
    beforeEach(() => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: SURVEY.id, computed: false, endDate: SURVEY.endDate, job: { id: 1 } });
    });

    it('claims the job as a fresh first attempt and records the run as manual', async () => {
        jobs = [job({ status: 'FAILED', attempts: 3, error: 'old' })];

        expect(await computeSurveyNow('USA', 19, 3, 'BRACKET_A' as never)).toEqual({ status: 'computed', rosters: [{}, {}] });

        expect(compute).toHaveBeenCalledWith('USA', 19, 3, 'BRACKET_A');
        expect(only()).toMatchObject({ status: 'DONE', attempts: 1, error: null, result: { trigger: 'manual' } });
    });

    it('throws JOB_RUNNING, and scores nothing, while the scheduler is running the job', async () => {
        jobs = [job({ status: 'RUNNING', startedAt: new Date() })];

        await expect(computeSurveyNow('USA', 19, 3)).rejects.toThrow('JOB_RUNNING');
        expect(compute).not.toHaveBeenCalled();
    });

    it('creates the job for an unscored survey that has none', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: SURVEY.id, computed: false, endDate: SURVEY.endDate, job: null });

        await computeSurveyNow('USA', 19, 3);

        expect(db.surveyJob.upsert).toHaveBeenCalled();
        expect(only()).toMatchObject({ id: 99, status: 'DONE' });
    });

    it('passes a survey scored before #111, or a missing one, straight to computeFanSurvey', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: SURVEY.id, computed: true, endDate: SURVEY.endDate, job: null });
        compute.mockResolvedValue({ status: 'already_computed' });
        expect(await computeSurveyNow('USA', 19, 3)).toEqual({ status: 'already_computed' });

        db.fanSurvey.findUnique.mockResolvedValue(null);
        compute.mockResolvedValue({ status: 'no_responses' });
        expect(await computeSurveyNow('USA', 19, 3)).toEqual({ status: 'no_responses' });

        expect(db.surveyJob.upsert).not.toHaveBeenCalled();
        expect(jobs).toHaveLength(0);
    });

    it('records a thrown error on the job and rethrows it', async () => {
        jobs = [job()];
        compute.mockRejectedValue(new Error('boom'));

        await expect(computeSurveyNow('USA', 19, 3)).rejects.toThrow('boom');
        expect(only()).toMatchObject({ status: 'WAITING', attempts: 1, error: 'boom' });
    });
});

describe('admin actions (#111)', () => {
    it('lists jobs with their survey', async () => {
        jobs = [job({ status: 'DONE', result: { status: 'computed', rostersUpdated: 2, trigger: 'scheduler' } })];

        const [view] = await listSurveyJobs();

        expect(view).toMatchObject({ id: 1, surveyId: SURVEY.id, franchise: 'USA', season: 19, episode: 3, status: 'DONE', attempts: 0 });
        expect(db.surveyJob.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    });

    it('Rerun sends a FAILED job back to WAITING, due now, with its attempts reset', async () => {
        jobs = [job({ status: 'FAILED', attempts: 3, error: 'boom', scheduledFor: new Date(0), finishedAt: new Date() })];

        const view = await rerunSurveyJob(1);

        expect(view).toMatchObject({ status: 'WAITING', attempts: 0, error: null, finishedAt: null });
        expect(only().scheduledFor.getTime()).toBeGreaterThan(Date.now() - 5000);
    });

    it('Cancel makes a WAITING job CANCELLED, and the scheduler skips it', async () => {
        jobs = [job()];

        expect((await cancelSurveyJob(1)).status).toBe('CANCELLED');
        await runDueSurveyJobs();
        expect(compute).not.toHaveBeenCalled();
    });

    it('Close now makes a WAITING job due now and closes its survey to votes', async () => {
        jobs = [job({ scheduledFor: new Date(Date.now() + 86_400_000) })];

        const view = await closeSurveyJobNow(1);

        expect(view.status).toBe('WAITING');
        expect(only().scheduledFor.getTime()).toBeLessThanOrEqual(Date.now());
        expect(db.fanSurvey.updateMany).toHaveBeenCalledWith({
            where: { id: SURVEY.id, endDate: { gt: expect.any(Date) } },
            data: { endDate: expect.any(Date) },
        });
        await runDueSurveyJobs();
        expect(compute).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['Rerun', rerunSurveyJob, 'WAITING'],
        ['Cancel', cancelSurveyJob, 'DONE'],
        ['Close now', closeSurveyJobNow, 'RUNNING'],
    ] as const)('%s on a job in the wrong state throws JOB_WRONG_STATE and changes nothing', async (_name, action, status) => {
        jobs = [job({ status })];

        await expect(action(1)).rejects.toThrow('JOB_WRONG_STATE');
        expect(only().status).toBe(status);
    });

    it('an action on a missing job throws JOB_NOT_FOUND', async () => {
        await expect(cancelSurveyJob(404)).rejects.toThrow('JOB_NOT_FOUND');
    });
});

describe('admin job routes (#111)', () => {
    const mockRes = () => {
        const res = {} as Response & { status: M; json: M };
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        return res;
    };
    const post = async (handler: (req: Request<unknown, unknown, never>, res: Response) => unknown, body: unknown) => {
        const res = mockRes();
        await handler({ body } as unknown as Request<unknown, unknown, never>, res);
        return res;
    };

    it('answers 200 with the job', async () => {
        jobs = [job()];
        const res = await post(surveyJobController.cancelSurveyJob, { jobId: 1 });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: 1, status: 'CANCELLED' }));
    });

    it('answers 400 without a valid jobId, 404 for a missing job and 409 for the wrong state', async () => {
        expect((await post(surveyJobController.rerunSurveyJob, {})).status).toHaveBeenCalledWith(400);
        expect((await post(surveyJobController.rerunSurveyJob, { jobId: 'x' })).status).toHaveBeenCalledWith(400);
        expect((await post(surveyJobController.rerunSurveyJob, { jobId: 404 })).status).toHaveBeenCalledWith(404);
        jobs = [job({ status: 'DONE' })];
        expect((await post(surveyJobController.rerunSurveyJob, { jobId: 1 })).status).toHaveBeenCalledWith(409);
    });

    it('lists jobs with 200', async () => {
        jobs = [job()];
        const res = mockRes();
        await surveyJobController.listSurveyJobs({} as Request, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith([expect.objectContaining({ id: 1, episode: 3 })]);
    });
});
