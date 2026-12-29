import logger from "../logger/LoggerImpl";
import { runDueSurveyJobs } from "../../services/surveyJob.service";
import { pruneOldExecutions } from "../../services/workflow.service";
import { acquireJobLease } from "../jobs/jobLease";

// Doc: Every INTERVAL_MS each server instance tries to take the scheduler lease (#123). Only the holder runs the
// Doc: tick, so with several instances the jobs run on one. The lease outlives one interval, so the holder keeps
// Doc: it while it is up, and another instance takes over within LEASE_TTL_MS after it stops. Each tick runs the
// Doc: survey scoring jobs that are due (#111). Each job is claimed atomically, and computeFanSurvey also claims
// Doc: each survey, so even two overlapping ticks can't score a survey twice.
const INTERVAL_MS = 10 * 60 * 1000; // run every 10 minutes
const LEASE_NAME = 'surveyScheduler';
const LEASE_TTL_MS = 15 * 60 * 1000;

// Doc: One scheduler tick: if this instance holds the lease, runs due survey jobs and prunes old workflow executions.
// Doc: Returns false when another instance holds the lease and nothing ran.
export async function runSchedulerTick(): Promise<boolean> {
    if (!(await acquireJobLease(LEASE_NAME, LEASE_TTL_MS))) {
        logger.debug('SurveyScheduler: another instance holds the scheduler lease, skipping');
        return false;
    }
    try {
        const ran = await runDueSurveyJobs();
        if (ran > 0) logger.info(`SurveyScheduler: ran ${ran} survey job(s)`);
    } catch (err) {
        logger.error('SurveyScheduler: running survey jobs failed', { err });
    }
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
