import prisma from "../../db/prisma.client";
import logger from "../logger/LoggerImpl";
import { computeFanSurvey } from "../../services/leagueOps.service";
import { pruneOldExecutions } from "../../services/workflow.service";
import { acquireJobLease } from "../jobs/jobLease";

// Doc: Every INTERVAL_MS each server instance tries to take the scheduler lease (#123). Only the holder runs the
// Doc: tick, so with several instances the jobs run on one. The lease outlives one interval, so the holder keeps
// Doc: it while it is up, and another instance takes over within LEASE_TTL_MS after it stops. computeFanSurvey
// Doc: also claims each survey atomically, so even two overlapping ticks can't score a survey twice.
const INTERVAL_MS = 10 * 60 * 1000; // run every 10 minutes
const LEASE_NAME = 'surveyScheduler';
const LEASE_TTL_MS = 15 * 60 * 1000;

async function computeClosedSurveys(): Promise<void> {
    const now = new Date();
    const closedUncomputed = await prisma.fanSurvey.findMany({
        where: { endDate: { lt: now }, computed: false },
        select: { episode: true, seasonRecord: { select: { franchise: true, season: true } } },
    });

    if (closedUncomputed.length === 0) return;

    logger.info(`SurveyScheduler: found ${closedUncomputed.length} uncomputed closed survey(s)`);

    for (const { seasonRecord: { franchise, season }, episode } of closedUncomputed) {
        try {
            const result = await computeFanSurvey(franchise, season, episode);
            switch (result.status) {
                case 'already_computed':
                    logger.info('SurveyScheduler: already computed (race condition guard)', { franchise, season, episode });
                    break;
                case 'no_responses':
                case 'no_rosters':
                case 'bracket_not_found':
                    logger.info('SurveyScheduler: nothing to compute, skipping', { franchise, season, episode, status: result.status });
                    break;
                case 'computed':
                    logger.info(`SurveyScheduler: computed survey — updated ${result.rosters.length} roster(s)`, { franchise, season, episode });
                    break;
            }
        } catch (err) {
            logger.error('SurveyScheduler: error computing survey', { franchise, season, episode, err });
        }
    }
}

// Doc: One scheduler tick: if this instance holds the lease, scores closed surveys and prunes old workflow executions.
// Doc: Returns false when another instance holds the lease and nothing ran.
export async function runSchedulerTick(): Promise<boolean> {
    if (!(await acquireJobLease(LEASE_NAME, LEASE_TTL_MS))) {
        logger.debug('SurveyScheduler: another instance holds the scheduler lease, skipping');
        return false;
    }
    await computeClosedSurveys();
    try {
        const pruned = await pruneOldExecutions();
        if (pruned > 0) logger.info(`SurveyScheduler: pruned ${pruned} old workflow execution(s)`);
    } catch (err) {
        logger.error('SurveyScheduler: pruning workflow executions failed', { err });
    }
    return true;
}

export function startSurveyScheduler(): void {
    logger.info(`SurveyScheduler: starting — will check for closed surveys every ${INTERVAL_MS / 60000} minutes`);
    // Run once on startup to catch any surveys that closed while the server was down
    runSchedulerTick().catch(err =>
        logger.error('SurveyScheduler: startup check failed', { err })
    );
    setInterval(() => {
        runSchedulerTick().catch(err =>
            logger.error('SurveyScheduler: interval check failed', { err })
        );
    }, INTERVAL_MS);
}
