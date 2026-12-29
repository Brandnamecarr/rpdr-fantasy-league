import { Request, Response } from 'express';
import { FlatRoster, rosterRow, rosterUpdateFrom, queenFindMany, fanVotes, SEASON_ID, queenId } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import * as leagueOpsController from '../controllers/leagueOps.controller';
import { adminWeeklyUpdate } from '../controllers/admin.controller';
import { weeklyUpdate, weeklySurvey, computeFanSurvey, AlreadyAppliedError } from '../services/leagueOps.service';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        roster: { findMany: jest.fn(), update: jest.fn() },
        queen: { updateMany: jest.fn(), findMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn() },
        episodeResult: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn() },
        episodeRosterScore: { create: jest.fn() },
        weeklySurveyResult: { create: jest.fn() },
        fanSurvey: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
        fanSurveyData: { findMany: jest.fn() },
        bracket: { findFirst: jest.fn() },
        surveyJob: { upsert: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));

type M = jest.Mock;
const db = prisma as unknown as {
    $transaction: M;
    roster: Record<'findMany' | 'update', M>;
    queen: Record<'updateMany' | 'findMany', M>;
    activeSeasons: { findUnique: M };
    episodeResult: Record<'findUnique' | 'findUniqueOrThrow' | 'create', M>;
    weeklySurveyResult: { create: M };
    episodeRosterScore: { create: M };
    fanSurvey: Record<'findUnique' | 'update' | 'updateMany', M>;
    fanSurveyData: { findMany: M };
    bracket: { findFirst: M };
    surveyJob: Record<'upsert' | 'updateMany' | 'findUniqueOrThrow', M>;
};

const roster: FlatRoster = {
    recordId: 7, leagueName: 'Werk Room', username: 'A@X.COM', teamName: 'Team A', franchise: 'USA', season: 19,
    queens: ['Shea', 'Bob'], currentPoints: 100, pointUpdates: [40, 60],
};

const uniqueViolation = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

const mockRes = () => {
    const res = {} as Response;
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

const episodeBody = {
    franchise: 'USA', season: 19, episode: 3, maxiWinner: ['Shea'], isSnatchGame: false, miniWinner: [],
    topQueens: [], safeQueens: [], bottomQueens: [], lipSyncWinner: [], eliminated: [],
};

beforeEach(() => {
    jest.clearAllMocks();
    // Interactive transactions run their callback against the same mocked client.
    db.$transaction.mockImplementation(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as unknown[]));
    db.roster.findMany.mockResolvedValue([rosterRow(roster)]);
    db.roster.update.mockImplementation(rosterUpdateFrom([roster]));
    db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
    db.queen.findMany.mockImplementation(queenFindMany);
    db.episodeResult.findUniqueOrThrow.mockResolvedValue({ id: 30 });
    db.fanSurvey.updateMany.mockResolvedValue({ count: 1 });
    // The manual route runs through the survey's job (#111).
    db.surveyJob.upsert.mockResolvedValue({ id: 9 });
    db.surveyJob.updateMany.mockResolvedValue({ count: 1 });
    db.surveyJob.findUniqueOrThrow.mockResolvedValue({ id: 9, attempts: 1, survey: { episode: 3, seasonRecord: { franchise: 'USA', season: 19 } } });
});

describe('weeklyUpdate rerun guard (#108)', () => {
    it('claims the episode, then scores every roster inside one transaction', async () => {
        db.episodeResult.findUnique.mockResolvedValue(null);
        db.episodeResult.create.mockResolvedValue({});

        const result = await weeklyUpdate('USA', 19, 3, ['Shea'], false, [], [], [], [], [], ['Bob']);

        expect(result).toHaveLength(1);
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(typeof db.$transaction.mock.calls[0][0]).toBe('function');
        expect(db.episodeResult.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            seasonId: SEASON_ID, episode: 3,
            queens: { create: [
                { queenId: queenId('Shea'), role: 'MAXI_WINNER', position: 1 },
                { queenId: queenId('Bob'), role: 'ELIMINATED', position: 1 },
            ] },
        }) });
        expect(db.roster.update).toHaveBeenCalledTimes(1);
        expect(db.queen.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { seasonId: SEASON_ID, name: { in: ['Bob'] } } }));
    });

    it('throws AlreadyAppliedError and writes nothing when the episode already has a result', async () => {
        db.episodeResult.findUnique.mockResolvedValue({ id: 1 });

        await expect(weeklyUpdate('USA', 19, 3, ['Shea'], false, [], [], [], [], [], ['Bob'])).rejects.toBeInstanceOf(AlreadyAppliedError);

        expect(db.episodeResult.create).not.toHaveBeenCalled();
        expect(db.roster.update).not.toHaveBeenCalled();
        expect(db.queen.updateMany).not.toHaveBeenCalled();
    });

    it('treats a unique violation from a concurrent call as already scored', async () => {
        db.episodeResult.findUnique.mockResolvedValue(null);
        db.episodeResult.create.mockRejectedValue(uniqueViolation());

        await expect(weeklyUpdate('USA', 19, 3, ['Shea'], false, [], [], [], [], [], [])).rejects.toBeInstanceOf(AlreadyAppliedError);
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns 409 with an Error message from POST /leagueOps/weeklyUpdate', async () => {
        db.episodeResult.findUnique.mockResolvedValue({ id: 1 });
        const res = mockRes();

        await leagueOpsController.weeklyUpdate({ body: episodeBody } as unknown as Request<unknown, unknown, typeof episodeBody>, res);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.stringContaining('already scored') });
    });

    it('returns 409 with an Error message from POST /admin/weeklyUpdate', async () => {
        db.episodeResult.findUnique.mockResolvedValue({ id: 1 });
        const res = mockRes();

        await adminWeeklyUpdate({ body: episodeBody } as Request, res);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.stringContaining('already scored') });
    });
});

describe('weeklySurvey rerun guard (#147)', () => {
    const surveyBody = { franchise: 'USA', season: 19, episode: 3, toots: ['Shea'], boots: [], iconicQueens: [], cringeQueens: [], queenOfTheWeek: [] };
    const call = async (body: Record<string, unknown>) => {
        const res = mockRes();
        await leagueOpsController.weeklySurvey({ body } as unknown as Request<unknown, unknown, never>, res);
        return res;
    };

    it('returns 400 without an episode', async () => {
        const { episode: _omit, ...noEpisode } = surveyBody;
        const res = await call(noEpisode);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.weeklySurveyResult.create).not.toHaveBeenCalled();
    });

    it('records the episode and merges the bonus into the last pointUpdates entry', async () => {
        db.weeklySurveyResult.create.mockResolvedValue({});
        const res = await call(surveyBody);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.weeklySurveyResult.create).toHaveBeenCalledWith({ data: { seasonId: SEASON_ID, episode: 3 } });
        // GOOD_RUNWAY for Shea (20) is added to the last entry and to the total.
        expect(db.roster.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { recordId: 7 },
            data: { currentPoints: { set: 120 }, pointUpdates: { set: [40, 80] } },
        }));
    });

    it('returns 409 on a second call and leaves every roster unchanged', async () => {
        db.weeklySurveyResult.create.mockRejectedValue(uniqueViolation());
        const res = await call(surveyBody);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.stringContaining('already applied') });
        expect(db.roster.findMany).not.toHaveBeenCalled();
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('runs the check and the writes in one interactive transaction', async () => {
        db.weeklySurveyResult.create.mockResolvedValue({});
        await weeklySurvey('USA', 19, 3, ['Shea'], [], [], [], []);
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(typeof db.$transaction.mock.calls[0][0]).toBe('function');
    });
});

describe('computeFanSurvey typed result (#121)', () => {
    const vote = { votes: fanVotes({ queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob' }) };
    const call = async () => {
        const res = mockRes();
        await leagueOpsController.computeFanSurvey({ body: { franchise: 'USA', season: 19, episode: 3 } } as unknown as Request<unknown, unknown, never>, res);
        return res;
    };

    it('returns already_computed, and the route answers 200', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: true });
        expect(await computeFanSurvey('USA', 19, 3)).toEqual({ status: 'already_computed' });
        expect((await call()).status).toHaveBeenCalledWith(200);
    });

    it('returns no_responses, and the route answers 404', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: false });
        db.fanSurveyData.findMany.mockResolvedValue([]);
        expect(await computeFanSurvey('USA', 19, 3)).toEqual({ status: 'no_responses' });
        expect((await call()).status).toHaveBeenCalledWith(404);
    });

    it('returns no_rosters when nobody plays the season', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: false });
        db.fanSurveyData.findMany.mockResolvedValue([vote]);
        db.roster.findMany.mockResolvedValue([]);
        expect(await computeFanSurvey('USA', 19, 3)).toEqual({ status: 'no_rosters' });
    });

    it('returns already_computed when another caller claimed the survey first (#123)', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: false });
        db.fanSurveyData.findMany.mockResolvedValue([vote]);
        db.fanSurvey.updateMany.mockResolvedValue({ count: 0 });
        expect(await computeFanSurvey('USA', 19, 3)).toEqual({ status: 'already_computed' });
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns computed with the rosters, marks the survey, and the route answers 201', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: false });
        db.fanSurveyData.findMany.mockResolvedValue([vote]);

        const result = await computeFanSurvey('USA', 19, 3);
        expect(result.status).toBe('computed');
        expect(result.status === 'computed' && result.rosters).toHaveLength(1);
        // The claim and the roster updates share one transaction (#123).
        expect(db.fanSurvey.updateMany).toHaveBeenCalledWith({ where: { id: 1, computed: false }, data: { computed: true } });

        const res = await call();
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({ updatedRosters: 1, rosters: expect.any(Array) });
    });
});
