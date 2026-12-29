import prisma from '../db/prisma.client';
import { startWorkflowExecution, getExecutionStatus, pruneOldExecutions } from '../services/workflow.service';
import { runSchedulerTick } from '../util/server/surveyScheduler';
import { acquireJobLease } from '../util/jobs/jobLease';
import { runDueSurveyJobs } from '../services/surveyJob.service';

// Doc: #123: background jobs are safe with more than one server instance. Workflow status lives in the
// Doc: database, and the scheduler runs only on the instance holding the JobLease.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $executeRaw: jest.fn(),
        workflowExecution: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() },
        workflowExecutionResults: { create: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/surveyJob.service', () => ({ runDueSurveyJobs: jest.fn() }));
jest.mock('../workflows/workflow.definitions', () => {
    const steps = [
        { name: 'first', run: jest.fn().mockResolvedValue('ok') },
        { name: 'second', run: jest.fn().mockRejectedValue(new Error('boom')) },
    ];
    return {
        WORKFLOWS: [{ id: 'Demo', name: 'Demo', steps }],
        getWorkflowDefinition: (id: string) => (id === 'Demo' ? { id: 'Demo', name: 'Demo', steps } : undefined),
    };
});

type M = jest.Mock;
const db = prisma as unknown as {
    $executeRaw: M;
    workflowExecution: Record<'create' | 'update' | 'findUnique' | 'deleteMany', M>;
    workflowExecutionResults: { create: M };
};

const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
    jest.clearAllMocks();
    db.workflowExecution.deleteMany.mockResolvedValue({ count: 0 });
});

describe('workflow status in the database', () => {
    it('creates the execution row before returning, then saves every step change', async () => {
        // Prisma serializes its arguments when called; copy them so later step changes don't show here.
        let created: unknown;
        db.workflowExecution.create.mockImplementation(async (args: unknown) => { created = JSON.parse(JSON.stringify(args)); });
        const id = await startWorkflowExecution('Demo');
        expect(id).toEqual(expect.any(String));
        expect(created).toEqual({
            data: expect.objectContaining({
                id, workflowName: 'Demo', overallStatus: 'running',
                steps: [{ name: 'first', status: 'pending' }, { name: 'second', status: 'pending' }],
            }),
        });

        for (let i = 0; i < 5; i++) await flush();
        const calls = db.workflowExecution.update.mock.calls;
        const last = calls[calls.length - 1]?.[0];
        expect(last).toEqual({
            where: { id },
            data: {
                overallStatus: 'failed',
                finishedAt: expect.any(Date),
                steps: [{ name: 'first', status: 'success', result: 'ok' }, { name: 'second', status: 'failed', result: 'boom' }],
            },
        });
        expect(db.workflowExecutionResults.create).toHaveBeenCalledWith({ data: expect.objectContaining({ name: 'Demo', result: 'Failed' }) });
    });

    it('returns undefined for an unknown workflow without writing', async () => {
        expect(await startWorkflowExecution('Nope')).toBeUndefined();
        expect(db.workflowExecution.create).not.toHaveBeenCalled();
    });

    it('any instance reads the status from the row', async () => {
        const startedAt = new Date('2026-12-14T10:00:00Z');
        db.workflowExecution.findUnique.mockResolvedValue({
            id: 'x', workflowName: 'Demo', steps: [{ name: 'first', status: 'running' }], overallStatus: 'running', startedAt, finishedAt: null,
        });
        expect(await getExecutionStatus('x')).toEqual({ workflowName: 'Demo', steps: [{ name: 'first', status: 'running' }], overallStatus: 'running', startedAt });

        db.workflowExecution.findUnique.mockResolvedValue(null);
        expect(await getExecutionStatus('gone')).toBeNull();
    });

    it('prunes rows older than 7 days', async () => {
        db.workflowExecution.deleteMany.mockResolvedValue({ count: 3 });
        expect(await pruneOldExecutions(new Date('2026-12-14T00:00:00Z'))).toBe(3);
        expect(db.workflowExecution.deleteMany).toHaveBeenCalledWith({ where: { startedAt: { lt: new Date('2026-12-07T00:00:00Z') } } });
    });
});

describe('scheduler runs on one instance', () => {
    it('acquireJobLease is true only when the upsert changed the row', async () => {
        db.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
        expect(await acquireJobLease('surveyScheduler', 60_000, 'a')).toBe(true);
        expect(await acquireJobLease('surveyScheduler', 60_000, 'b')).toBe(false);
        const sql = (db.$executeRaw.mock.calls[0][0] as string[]).join('?');
        expect(sql).toContain('ON CONFLICT ("name") DO UPDATE');
        expect(sql).toContain('"JobLease"."lockedUntil" < (NOW() AT TIME ZONE \'UTC\') OR "JobLease"."holder" = EXCLUDED."holder"');
    });

    it('an instance without the lease does nothing', async () => {
        db.$executeRaw.mockResolvedValue(0);
        expect(await runSchedulerTick()).toBe(false);
        expect(runDueSurveyJobs).not.toHaveBeenCalled();
        expect(db.workflowExecution.deleteMany).not.toHaveBeenCalled();
    });

    it('the lease holder runs due survey jobs (#111) and prunes old executions', async () => {
        db.$executeRaw.mockResolvedValue(1);
        (runDueSurveyJobs as M).mockResolvedValue(1);

        expect(await runSchedulerTick()).toBe(true);
        expect(runDueSurveyJobs).toHaveBeenCalledTimes(1);
        expect(db.workflowExecution.deleteMany).toHaveBeenCalled();
    });

    it('still prunes when running the survey jobs throws', async () => {
        db.$executeRaw.mockResolvedValue(1);
        (runDueSurveyJobs as M).mockRejectedValue(new Error('db down'));

        expect(await runSchedulerTick()).toBe(true);
        expect(db.workflowExecution.deleteMany).toHaveBeenCalled();
    });
});
