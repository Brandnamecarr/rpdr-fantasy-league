import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import { BracketName, Prisma, SurveyJobStatus } from '@prisma/client';
import { computeFanSurvey } from './leagueOps.service';
import { findSeasonId } from '../util/relations/resolve';
import { FanSurveyComputeResult } from '../types/domain-types';
import { SurveyJobResult, SurveyJobView } from '../types/api-types';

// Doc: Survey scoring jobs (#111). Each FanSurvey gets one SurveyJob, created by openFanSurvey() and due at the
// Doc: survey's endDate. The scheduler runs due jobs (runDueSurveyJobs); the admin lists them and reruns,
// Doc: cancels or closes them early from the Workflows tab. computeFanSurvey() still guarantees a survey is
// Doc: scored at most once; the job claim (WAITING -> RUNNING) keeps two runners off the same job.

// Doc: A thrown error is retried until a job has used this many attempts, then it's FAILED.
export const MAX_ATTEMPTS = 3;
// Doc: Wait before a retry: this times the attempts used so far (10 min, then 20 min).
export const RETRY_STEP_MS = 10 * 60 * 1000;
// Doc: A job RUNNING longer than this was cut off (crash or redeploy) and counts as a failed attempt.
export const STUCK_AFTER_MS = 15 * 60 * 1000;
const ERROR_MAX_LENGTH = 1000;
const LIST_LIMIT = 100;

type Trigger = SurveyJobResult['trigger'];

const jobInclude = { survey: { select: { episode: true, seasonRecord: { select: { franchise: true, season: true } } } } } as const;
type JobWithSurvey = Prisma.SurveyJobGetPayload<{ include: typeof jobInclude }>;

const toView = (job: JobWithSurvey): SurveyJobView => ({
    id: job.id,
    surveyId: job.surveyId,
    franchise: job.survey.seasonRecord.franchise,
    season: job.survey.seasonRecord.season,
    episode: job.survey.episode,
    status: job.status,
    scheduledFor: job.scheduledFor,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    attempts: job.attempts,
    result: job.result as SurveyJobResult | null,
    error: job.error,
});

// Doc: Maps computeFanSurvey's result to the job's final state. no_rosters and bracket_not_found are FAILED
// Doc: with no automatic retry: retrying can't help until the admin fixes the cause and clicks Rerun.
export const outcomeFor = (r: FanSurveyComputeResult, trigger: Trigger): { status: SurveyJobStatus; error: string | null; result: SurveyJobResult } => {
    switch (r.status) {
        case 'computed':
            return { status: 'DONE', error: null, result: { status: r.status, rostersUpdated: r.rosters.length, trigger } };
        case 'already_computed':
            return { status: 'DONE', error: null, result: { status: r.status, rostersUpdated: 0, trigger } };
        case 'no_responses':
            return { status: 'NO_RESPONSES', error: null, result: { status: r.status, trigger } };
        case 'no_rosters':
            return { status: 'FAILED', error: 'The season has no rosters to score.', result: { status: r.status, trigger } };
        case 'bracket_not_found':
            return { status: 'FAILED', error: 'The bracket was not found.', result: { status: r.status, trigger } };
    }
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX_LENGTH);

// Doc: Records a failed attempt on a RUNNING job: back to WAITING with a growing delay while attempts are
// Doc: left, otherwise FAILED. Only changes the job if it's still RUNNING.
const recordFailedAttempt = async (jobId: number, attempts: number, error: string, now: Date): Promise<SurveyJobStatus> => {
    const status: SurveyJobStatus = attempts >= MAX_ATTEMPTS ? 'FAILED' : 'WAITING';
    await prisma.surveyJob.updateMany({
        where: { id: jobId, status: 'RUNNING' },
        data: status === 'FAILED'
            ? { status, error, finishedAt: now }
            : { status, error, scheduledFor: new Date(now.getTime() + RETRY_STEP_MS * attempts) },
    });
    return status;
};

// Doc: Runs a job this caller has just claimed (it's RUNNING): scores the survey and records the outcome.
// Doc: A thrown error is recorded as a failed attempt and rethrown.
const executeClaimed = async (jobId: number, trigger: Trigger, bracketName?: BracketName): Promise<FanSurveyComputeResult> => {
    const job = await prisma.surveyJob.findUniqueOrThrow({ where: { id: jobId }, include: jobInclude });
    const { franchise, season } = job.survey.seasonRecord;
    const episode = job.survey.episode;
    try {
        const result = await computeFanSurvey(franchise, season, episode, bracketName);
        const outcome = outcomeFor(result, trigger);
        await prisma.surveyJob.updateMany({
            where: { id: jobId, status: 'RUNNING' },
            data: { status: outcome.status, error: outcome.error, result: outcome.result as unknown as Prisma.InputJsonValue, finishedAt: new Date() },
        });
        logger.info('SurveyJob.Service.ts: executeClaimed() - job finished', { jobId, franchise, season, episode, status: outcome.status, trigger });
        return result;
    } catch (err) {
        const status = await recordFailedAttempt(jobId, job.attempts, messageOf(err), new Date());
        logger.error('SurveyJob.Service.ts: executeClaimed() - attempt failed', { jobId, franchise, season, episode, attempts: job.attempts, status, err });
        throw err;
    }
};

// Doc: Treats every job RUNNING for longer than STUCK_AFTER_MS as a failed attempt. Returns how many it found.
export const recoverStuckJobs = async (now: Date = new Date()): Promise<number> => {
    const stuck = await prisma.surveyJob.findMany({
        where: { status: 'RUNNING', startedAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
        select: { id: true, attempts: true },
    });
    for (const job of stuck) {
        const status = await recordFailedAttempt(job.id, job.attempts, 'The run was cut off before it finished (server restart or timeout).', now);
        logger.warn('SurveyJob.Service.ts: recoverStuckJobs() - recovered a stuck job', { jobId: job.id, attempts: job.attempts, status });
    }
    return stuck.length;
};

// Doc: One scheduler pass: recovers stuck jobs, then claims and runs every WAITING job that's due, oldest first.
// Doc: A job another runner claimed first is skipped. Errors are logged per job and never thrown.
// Doc: Returns how many jobs this pass ran.
export const runDueSurveyJobs = async (now: Date = new Date()): Promise<number> => {
    await recoverStuckJobs(now);
    const due = await prisma.surveyJob.findMany({
        where: { status: 'WAITING', scheduledFor: { lte: now } },
        select: { id: true },
        orderBy: { scheduledFor: 'asc' },
    });
    let ran = 0;
    for (const { id } of due) {
        const claimed = await prisma.surveyJob.updateMany({
            where: { id, status: 'WAITING' },
            data: { status: 'RUNNING', startedAt: new Date(), finishedAt: null, attempts: { increment: 1 } },
        });
        if (claimed.count === 0) continue;
        ran++;
        try {
            await executeClaimed(id, 'scheduler');
        } catch {
            // Already logged and recorded on the job by executeClaimed.
        }
    }
    return ran;
};

// Doc: The manual POST /leagueOps/computeFanSurvey: scores an episode now, through its job so the run is recorded.
// Doc: Claims the job from any state but RUNNING, as a fresh first attempt. A survey with no job (scored before
// Doc: #111, or none exists) is passed straight to computeFanSurvey, as before.
// Doc: Throws 'JOB_RUNNING' when the job is running right now. Rethrows a scoring error after recording it.
export const computeSurveyNow = async (franchise: string, season: number, episode: number, bracketName?: BracketName): Promise<FanSurveyComputeResult> => {
    const seasonId = await findSeasonId(prisma, franchise, season);
    const survey = seasonId === null ? null : await prisma.fanSurvey.findUnique({
        where: { seasonId_episode: { seasonId, episode } },
        select: { id: true, computed: true, endDate: true, job: { select: { id: true } } },
    });
    if (!survey || (!survey.job && survey.computed)) return computeFanSurvey(franchise, season, episode, bracketName);

    const jobId = survey.job?.id ?? (await prisma.surveyJob.upsert({
        where: { surveyId: survey.id },
        create: { surveyId: survey.id, status: 'WAITING', scheduledFor: survey.endDate },
        update: {},
        select: { id: true },
    })).id;
    const claimed = await prisma.surveyJob.updateMany({
        where: { id: jobId, status: { not: 'RUNNING' } },
        data: { status: 'RUNNING', startedAt: new Date(), finishedAt: null, error: null, attempts: 1 },
    });
    if (claimed.count === 0) throw new Error('JOB_RUNNING');
    return executeClaimed(jobId, 'manual', bracketName);
};

// Doc: The most recent survey jobs, latest due first (at most LIST_LIMIT).
export const listSurveyJobs = async (): Promise<SurveyJobView[]> => {
    const jobs = await prisma.surveyJob.findMany({ include: jobInclude, orderBy: [{ scheduledFor: 'desc' }, { id: 'desc' }], take: LIST_LIMIT });
    return jobs.map(toView);
};

const getView = async (jobId: number): Promise<SurveyJobView> =>
    toView(await prisma.surveyJob.findUniqueOrThrow({ where: { id: jobId }, include: jobInclude }));

// Doc: Throws 'JOB_NOT_FOUND' or 'JOB_WRONG_STATE' for an action that changed no row.
const rejectAction = async (jobId: number, db: Prisma.TransactionClient = prisma): Promise<never> => {
    const exists = await db.surveyJob.findUnique({ where: { id: jobId }, select: { id: true } });
    throw new Error(exists ? 'JOB_WRONG_STATE' : 'JOB_NOT_FOUND');
};

// Doc: Admin Rerun: a FAILED job goes back to WAITING, due now, with its attempts reset. A failed run wrote no
// Doc: points, so this is always safe. Throws 'JOB_NOT_FOUND' or 'JOB_WRONG_STATE'.
export const rerunSurveyJob = async (jobId: number): Promise<SurveyJobView> => {
    const changed = await prisma.surveyJob.updateMany({
        where: { id: jobId, status: 'FAILED' },
        data: { status: 'WAITING', scheduledFor: new Date(), attempts: 0, startedAt: null, finishedAt: null, error: null },
    });
    if (changed.count === 0) await rejectAction(jobId);
    logger.info('SurveyJob.Service.ts: rerunSurveyJob() - job queued again', { jobId });
    return getView(jobId);
};

// Doc: Admin Cancel: a WAITING job becomes CANCELLED and won't run. Throws 'JOB_NOT_FOUND' or 'JOB_WRONG_STATE'.
export const cancelSurveyJob = async (jobId: number): Promise<SurveyJobView> => {
    const changed = await prisma.surveyJob.updateMany({
        where: { id: jobId, status: 'WAITING' },
        data: { status: 'CANCELLED', finishedAt: new Date() },
    });
    if (changed.count === 0) await rejectAction(jobId);
    logger.info('SurveyJob.Service.ts: cancelSurveyJob() - job cancelled', { jobId });
    return getView(jobId);
};

// Doc: Admin Close now: a WAITING job becomes due now, and its survey stops taking votes now (endDate moves up
// Doc: if it's later), so no vote lands after scoring. The next scheduler tick scores it.
// Doc: Throws 'JOB_NOT_FOUND' or 'JOB_WRONG_STATE'.
export const closeSurveyJobNow = async (jobId: number): Promise<SurveyJobView> => {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
        const changed = await tx.surveyJob.updateMany({ where: { id: jobId, status: 'WAITING' }, data: { scheduledFor: now } });
        if (changed.count === 0) await rejectAction(jobId, tx);
        const { surveyId } = await tx.surveyJob.findUniqueOrThrow({ where: { id: jobId }, select: { surveyId: true } });
        await tx.fanSurvey.updateMany({ where: { id: surveyId, endDate: { gt: now } }, data: { endDate: now } });
    });
    logger.info('SurveyJob.Service.ts: closeSurveyJobNow() - survey closed early', { jobId });
    return getView(jobId);
};
