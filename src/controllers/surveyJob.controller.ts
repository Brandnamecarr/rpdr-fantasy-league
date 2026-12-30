import { Request, Response } from 'express';
import * as surveyJobService from '../services/surveyJob.service';
import logger from '../util/logger/LoggerImpl';
import { SurveyJobActionBody, SurveyJobView } from '../types/api-types';

// Doc: Admin endpoints for survey scoring jobs (#111), used by the Workflows tab. All are behind protectAdmin.

// Doc: Route: GET /admin/surveyJobs - the latest survey scoring jobs, latest due first.
export const listSurveyJobs = async (_req: Request, res: Response) => {
    try {
        return res.status(200).json(await surveyJobService.listSurveyJobs());
    } catch (error) {
        logger.error('SurveyJob.Controller.ts: listSurveyJobs() - failed', { error });
        return res.status(500).json({ Error: 'Failed to load survey jobs' });
    }
};

// Doc: Shared by the three job actions: validates jobId, runs the action, maps its error codes to 404 and 409.
const jobAction = (name: string, action: (jobId: number) => Promise<SurveyJobView>) =>
    async (req: Request<unknown, unknown, SurveyJobActionBody>, res: Response) => {
        const jobId = Number(req.body?.jobId);
        if (!Number.isInteger(jobId) || jobId <= 0) {
            return res.status(400).json({ Error: 'jobId is required' });
        }
        try {
            return res.status(200).json(await action(jobId));
        } catch (error) {
            const code = error instanceof Error ? error.message : '';
            if (code === 'JOB_NOT_FOUND') return res.status(404).json({ Error: 'Survey job not found' });
            if (code === 'JOB_WRONG_STATE') return res.status(409).json({ Error: 'The job is not in a state that allows this. Refresh the list.' });
            logger.error(`SurveyJob.Controller.ts: ${name}() - failed`, { error, jobId });
            return res.status(500).json({ Error: 'Failed to update the survey job' });
        }
    };

// Doc: Route: POST /admin/surveyJobs/rerun (body: {jobId}) - FAILED → WAITING, due now. 409 in any other state.
export const rerunSurveyJob = jobAction('rerunSurveyJob', surveyJobService.rerunSurveyJob);

// Doc: Route: POST /admin/surveyJobs/cancel (body: {jobId}) - WAITING → CANCELLED. 409 in any other state.
export const cancelSurveyJob = jobAction('cancelSurveyJob', surveyJobService.cancelSurveyJob);

// Doc: Route: POST /admin/surveyJobs/closeNow (body: {jobId}) - closes a WAITING job's survey now; the next tick scores it.
export const closeSurveyJobNow = jobAction('closeSurveyJobNow', surveyJobService.closeSurveyJobNow);
