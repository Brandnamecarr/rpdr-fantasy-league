import { openFanSurvey } from '../services/leagueOps.service';
import prisma from '../db/prisma.client';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        fanSurvey: { upsert: jest.fn() },
        surveyJob: { upsert: jest.fn(), updateMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

type M = jest.Mock;
const db = prisma as unknown as {
    $transaction: M;
    fanSurvey: { upsert: M };
    surveyJob: Record<'upsert' | 'updateMany', M>;
    activeSeasons: { findUnique: M };
};
const SEASON_ID = 42;
const SURVEY_ID = 1;
const start = new Date('2026-12-06T00:00:00Z');
const end = new Date('2026-12-12T00:00:00Z');
const where = { seasonId_episode: { seasonId: SEASON_ID, episode: 7 } };

const surveyRow = (computed: boolean) => async ({ create }: { create: object }) =>
    ({ id: SURVEY_ID, computed, ...create, seasonRecord: { franchise: 'Allstars', season: 11 } });

describe('openFanSurvey', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.fanSurvey.upsert.mockImplementation(surveyRow(false));
        db.surveyJob.upsert.mockResolvedValue({});
        db.surveyJob.updateMany.mockResolvedValue({ count: 1 });
    });

    it('saves the runway theme on create and update when one is given', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end, 'Paris, France');

        expect(db.fanSurvey.upsert).toHaveBeenCalledWith(expect.objectContaining({
            where,
            create: { seasonId: SEASON_ID, episode: 7, startDate: start, endDate: end, runwayTheme: 'Paris, France' },
            update: { startDate: start, endDate: end, runwayTheme: 'Paris, France' },
        }));
    });

    it('leaves an existing theme alone when none is given', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end);

        const { update } = db.fanSurvey.upsert.mock.calls[0][0];
        expect(update).toEqual({ startDate: start, endDate: end });
        expect('runwayTheme' in update).toBe(false);
    });

    it('schedules a WAITING scoring job for endDate in the same transaction (#111)', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end);

        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.surveyJob.upsert).toHaveBeenCalledWith({
            where: { surveyId: SURVEY_ID },
            create: { surveyId: SURVEY_ID, status: 'WAITING', scheduledFor: end },
            update: {},
        });
    });

    it('reopening resets a job that is not RUNNING or DONE to WAITING with no attempts used (#111)', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end);

        expect(db.surveyJob.updateMany).toHaveBeenCalledWith({
            where: { surveyId: SURVEY_ID, status: { notIn: ['RUNNING', 'DONE'] } },
            data: { status: 'WAITING', scheduledFor: end, attempts: 0, startedAt: null, finishedAt: null, error: null },
        });
    });

    it('does not schedule a job for a survey that is already scored (#111)', async () => {
        db.fanSurvey.upsert.mockImplementation(surveyRow(true));

        await openFanSurvey('Allstars', 11, 7, start, end);

        expect(db.surveyJob.upsert).not.toHaveBeenCalled();
        expect(db.surveyJob.updateMany).not.toHaveBeenCalled();
    });
});
