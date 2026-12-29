import { Request, Response, Router } from 'express';
import { FlatRoster, rosterRow, leagueRow, queenFindMany, fanVotes, finaleRow, queenId, SEASON_ID } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import { rescoreEpisode as rescoreRoute, closeSeason as closeSeasonRoute, computeSeasonFinale as computeSeasonFinaleRoute } from '../controllers/admin.controller';
import { updateSeason as updateSeasonRoute } from '../controllers/activeSeasons.controller';
import {
    weeklyUpdate, rescoreEpisode, closeSeason, computeSeasonFinale, endOfSeasonUpdate, getTalliedFanSurveyResults,
    EpisodeNotScoredError, RescoreUnavailableError, CloseSeasonError, AlreadyAppliedError,
} from '../services/leagueOps.service';
import { archiveLeagueSeason } from '../services/league.service';
import { requireAdmin } from '../util/credentials/TokenManager';
import leagueOpsRoutes from '../routes/leagueOps.routes';
import { PointManipulation, LeaguePointAwards } from '../enums/enums';

// Doc: #148 (rescore an episode), #122 (Close season) and #120 (keep fan survey data when archiving).

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
        user: { findUnique: jest.fn() },
        roster: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
        league: { findMany: jest.fn(), deleteMany: jest.fn() },
        leagueHistory: { createMany: jest.fn() },
        leagueInvite: { deleteMany: jest.fn() },
        rosterHistory: { createMany: jest.fn() },
        queen: { findMany: jest.fn(), updateMany: jest.fn() },
        episodeResult: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn(), update: jest.fn() },
        episodeResultQueen: { findMany: jest.fn(), deleteMany: jest.fn() },
        episodeRosterScore: { create: jest.fn(), findMany: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
        seasonFinaleResponse: { findMany: jest.fn() },
        fanSurvey: { findMany: jest.fn(), deleteMany: jest.fn(), count: jest.fn() },
        fanSurveyData: { findMany: jest.fn(), deleteMany: jest.fn() },
        fanSurveyHistory: { createMany: jest.fn(), findMany: jest.fn() },
        fanSurveyDataHistory: { createMany: jest.fn(), findMany: jest.fn() },
        bracket: { findFirst: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));
jest.mock('cheerio', () => ({}));

type M = jest.Mock;
const db = prisma as unknown as Record<string, Record<string, M>> & { $transaction: M; $queryRaw: M };

const flatRoster = (overrides: Partial<FlatRoster> = {}): FlatRoster => ({
    recordId: 7, leagueName: 'Werk Room', username: 'A@X.COM', teamName: 'Team A', franchise: 'USA', season: 19,
    queens: ['Shea', 'Bob'], currentPoints: 100, pointUpdates: [40, 60], ...overrides,
});
const roster = (overrides: Partial<FlatRoster> = {}) => rosterRow(flatRoster(overrides));
// A live fan survey response in its relation shape (#117).
const surveyResponse = () => ({
    id: 8, surveyId: 4, submittedById: 5, completedAt: new Date('2026-01-02'),
    survey: { episode: 1, seasonRecord: { franchise: 'USA', season: 19 } },
    submitter: { email: 'A@X.COM' },
    votes: fanVotes({ queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob' }),
});
// The EpisodeResult lock now selects only the id; who was eliminated comes from EpisodeResultQueen (#117).
const scoredEpisode = (eliminated: string[] = []) => {
    db.$queryRaw.mockResolvedValue([{ id: 9 }]);
    db.episodeResultQueen.findMany.mockResolvedValue(eliminated.map(name => ({ queen: { name } })));
};

const mockRes = () => {
    const res = {} as Response & { status: M; json: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

const noResults = { maxiWinner: [], isSnatchGame: false, miniWinner: [], topQueens: [], safeQueens: [], bottomQueens: [], lipSyncWinner: [], eliminated: [] };

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as unknown[]));
    db.roster.update.mockImplementation(async ({ where, data }: { where: { recordId: number }; data: { currentPoints: { set: number }; pointUpdates: { set?: number[] } } }) =>
        roster({ recordId: where.recordId, currentPoints: data.currentPoints.set, pointUpdates: data.pointUpdates.set ?? [] }));
    for (const model of ['leagueHistory', 'rosterHistory', 'fanSurveyHistory', 'fanSurveyDataHistory']) {
        db[model].createMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
    }
    db.queen.findMany.mockImplementation(async (args?: { where?: { name?: { in?: string[] } } }) =>
        args?.where?.name ? queenFindMany(args) : ['Shea', 'Bob'].map(name => ({ queenId: queenId(name), name })));
    db.episodeResult.findUniqueOrThrow.mockResolvedValue({ id: 9 });
});

describe('weeklyUpdate stores what rescoring needs (#148)', () => {
    it('saves the full results and one ledger row per roster', async () => {
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.episodeResult.findUnique.mockResolvedValue(null);
        db.episodeResult.create.mockResolvedValue({});
        db.roster.findMany.mockResolvedValue([roster({ currentPoints: 5 })]);

        await weeklyUpdate('USA', 19, 3, [], false, ['Shea'], [], [], ['Bob'], [], ['Bob']);

        expect(db.episodeResult.create).toHaveBeenCalledWith({ data: expect.objectContaining({
            bracketId: null,
            queens: { create: [
                { queenId: queenId('Shea'), role: 'MINI_WINNER', position: 1 },
                { queenId: queenId('Bob'), role: 'BOTTOM', position: 1 },
                { queenId: queenId('Bob'), role: 'ELIMINATED', position: 1 },
            ] },
        }) });
        // Shea's mini win plus Bob's elimination; the floor at 0 can make applied differ from earned.
        const earned = PointManipulation.MINI_CHALLENGE_WIN + PointManipulation.ELIMINATED;
        const applied = Math.max(0, 5 + earned) - 5;
        expect(db.episodeRosterScore.create).toHaveBeenCalledWith({
            data: { episodeResultId: 9, rosterRecordId: 7, queenIds: [queenId('Shea'), queenId('Bob')], earned, applied, pointIndex: 2 },
        });
    });
});

describe('rescoreEpisode (#148)', () => {
    const ledgerRow = { id: 1, episodeResultId: 9, rosterRecordId: 7, queenIds: [queenId('Shea'), queenId('Bob')], earned: 10, applied: 10, pointIndex: 1 };

    beforeEach(() => {
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.episodeResultQueen.findMany.mockResolvedValue([]);
    });

    it('throws EpisodeNotScoredError, writing nothing, when the episode was never scored', async () => {
        db.$queryRaw.mockResolvedValue([]);
        await expect(rescoreEpisode('USA', 19, 2, noResults)).rejects.toBeInstanceOf(EpisodeNotScoredError);
        expect(db.roster.update).not.toHaveBeenCalled();
        expect(db.episodeResult.update).not.toHaveBeenCalled();
    });

    it('throws RescoreUnavailableError for an episode scored before the ledger existed', async () => {
        scoredEpisode();
        db.episodeRosterScore.findMany.mockResolvedValue([]);
        await expect(rescoreEpisode('USA', 19, 2, noResults)).rejects.toBeInstanceOf(RescoreUnavailableError);
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('replaces the old points with the corrected ones, keeping survey points in the same entry', async () => {
        scoredEpisode();
        db.episodeRosterScore.findMany.mockResolvedValue([ledgerRow]);
        // Entry 1 holds 10 episode points plus 50 survey points merged in later.
        db.roster.findUnique.mockResolvedValue(roster({ currentPoints: 100, pointUpdates: [40, 60] }));

        const updated = await rescoreEpisode('USA', 19, 2, { ...noResults, maxiWinner: ['Bob'] });

        const earned = PointManipulation.MAXI_CHALLENGE_WIN;
        expect(updated[0].currentPoints).toBe(90 + earned);
        expect(updated[0].pointUpdates).toEqual([40, 50 + earned]);
        expect(db.episodeRosterScore.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { earned, applied: earned } });
        expect(db.episodeResultQueen.deleteMany).toHaveBeenCalledWith({ where: { episodeResultId: 9 } });
        expect(db.episodeResult.update).toHaveBeenCalledWith({ where: { id: 9 }, data: expect.objectContaining({
            queens: { create: [{ queenId: queenId('Bob'), role: 'MAXI_WINNER', position: 1 }] }, rescoredAt: expect.any(Date),
        }) });
        // Everything ran in one transaction, after locking the EpisodeResult row.
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(String(db.$queryRaw.mock.calls[0][0].join(''))).toContain('FOR UPDATE');
    });

    it('scores the queens the roster had when the episode was first scored', async () => {
        scoredEpisode();
        db.episodeRosterScore.findMany.mockResolvedValue([{ ...ledgerRow, queenIds: [queenId('Shea')] }]);
        db.roster.findUnique.mockResolvedValue(roster({ queens: ['Bob'] }));

        const updated = await rescoreEpisode('USA', 19, 2, { ...noResults, maxiWinner: ['Bob'] });
        expect(updated[0].currentPoints).toBe(90);
    });

    it('puts wrongly eliminated queens back to ACTIVE and eliminates the corrected ones', async () => {
        scoredEpisode(['Bob']);
        db.episodeRosterScore.findMany.mockResolvedValue([ledgerRow]);
        db.roster.findUnique.mockResolvedValue(roster());

        await rescoreEpisode('USA', 19, 2, { ...noResults, eliminated: ['Shea'] });

        expect(db.queen.updateMany).toHaveBeenCalledWith({ where: { seasonId: SEASON_ID, name: { in: ['Bob'] }, status: 'ELIMINATED' }, data: { status: 'ACTIVE' } });
        expect(db.queen.updateMany).toHaveBeenCalledWith({ where: { seasonId: SEASON_ID, name: { in: ['Shea'] } }, data: { status: 'ELIMINATED' } });
    });

    it('skips rosters deleted since the episode was scored', async () => {
        scoredEpisode();
        db.episodeRosterScore.findMany.mockResolvedValue([ledgerRow]);
        db.roster.findUnique.mockResolvedValue(null);
        expect(await rescoreEpisode('USA', 19, 2, noResults)).toEqual([]);
    });

    it('route: 404 never scored, 409 scored before the ledger, 400 bad body, 200 with rosters', async () => {
        const body = { franchise: 'USA', season: 19, episode: 2, ...noResults };
        const call = async (b: object) => { const res = mockRes(); await rescoreRoute({ body: b } as Request, res); return res; };

        db.$queryRaw.mockResolvedValue([]);
        expect((await call(body)).status).toHaveBeenCalledWith(404);

        scoredEpisode();
        db.episodeRosterScore.findMany.mockResolvedValue([]);
        expect((await call(body)).status).toHaveBeenCalledWith(409);

        expect((await call({ franchise: 'USA', season: 19 })).status).toHaveBeenCalledWith(400);
        expect((await call({ ...body, maxiWinner: 'Bob' })).status).toHaveBeenCalledWith(400);

        db.episodeRosterScore.findMany.mockResolvedValue([ledgerRow]);
        db.roster.findUnique.mockResolvedValue(roster());
        const ok = await call(body);
        expect(ok.status).toHaveBeenCalledWith(200);
        expect(ok.json).toHaveBeenCalledWith({ updatedRosters: 1, rosters: expect.any(Array) });
    });

    it('POST /leagueOps/rescoreEpisode is mounted behind requireAdmin, which answers 403 to a non-admin', async () => {
        const layer = (leagueOpsRoutes as Router).stack.find(l => l.route?.path === '/rescoreEpisode');
        expect(layer?.route?.stack.map(s => s.handle)).toContain(requireAdmin);

        db.user.findUnique.mockResolvedValue({ isAdmin: false });
        const res = mockRes();
        const next = jest.fn();
        await requireAdmin({ user: { id: 2, email: 'QUEEN@X.COM' }, method: 'POST', originalUrl: '/leagueOps/rescoreEpisode' } as never, res, next);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });
});

describe('Close season (#122)', () => {
    const season = (overrides: object = {}) => ({ seasonId: 1, franchise: 'USA', season: 19, activityStatus: 'ACTIVE', endedAt: new Date(), finaleScoredAt: null, ...overrides });
    const vote = finaleRow(1, 'A@X.COM', 'USA', 19, { winner: 'Shea', runnerUp: 'Bob', missCongeniality: 'Bob', bestDressed: 'Shea', fanFavorite: 'Shea', tradeOfTheSeason: 'Bob', mostImproved: 'Bob' });
    const liveSeason = () => {
        db.league.findMany.mockResolvedValue([leagueRow({ id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'A@X.COM', users: ['A@X.COM'], maxPlayers: 8 })]);
        db.roster.findMany.mockResolvedValue([roster()]);
        db.fanSurvey.findMany.mockResolvedValue([{ id: 4, seasonId: 1, episode: 1, startDate: new Date(), endDate: new Date(), computed: true, runwayTheme: null }]);
        db.fanSurveyData.findMany.mockResolvedValue([surveyResponse()]);
    };

    it('404 for an unknown season, 409 before endOfSeasonUpdate ran, 409 once INACTIVE', async () => {
        db.activeSeasons.findUnique.mockResolvedValue(null);
        await expect(closeSeason('USA', 19)).rejects.toMatchObject({ status: 404 });
        db.activeSeasons.findUnique.mockResolvedValue(season({ endedAt: null }));
        await expect(closeSeason('USA', 19)).rejects.toMatchObject({ status: 409 });
        db.activeSeasons.findUnique.mockResolvedValue(season({ activityStatus: 'INACTIVE' }));
        await expect(closeSeason('USA', 19)).rejects.toBeInstanceOf(CloseSeasonError);
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('scores the finale poll, then archives and sets INACTIVE, in one transaction', async () => {
        db.activeSeasons.findUnique.mockResolvedValue(season());
        db.seasonFinaleResponse.findMany.mockResolvedValue([vote]);
        db.activeSeasons.updateMany.mockResolvedValue({ count: 1 });
        liveSeason();

        const result = await closeSeason('USA', 19);

        expect(result).toEqual({ finale: 'scored', archivedLeagues: 1, archivedRosters: 1, archivedSurveys: 1, archivedSurveyResponses: 1 });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.activeSeasons.updateMany).toHaveBeenCalledWith({ where: { franchise: 'USA', season: 19, finaleScoredAt: null }, data: { finaleScoredAt: expect.any(Date) } });
        const finalePoints = LeaguePointAwards.WINNER + LeaguePointAwards.BEST_DRESSED + LeaguePointAwards.FAN_FAVORITE
            + LeaguePointAwards.RUNNER_UP + LeaguePointAwards.MISS_CONGENIALITY + LeaguePointAwards.TRADE_OF_THE_SEASON + LeaguePointAwards.MOST_IMPROVED;
        expect(db.roster.update).toHaveBeenCalledWith(expect.objectContaining({ data: { currentPoints: { set: 100 + finalePoints }, pointUpdates: { set: [40, 60 + finalePoints] } } }));
        expect(db.activeSeasons.update).toHaveBeenCalledWith({ where: { franchise_season: { franchise: 'USA', season: 19 } }, data: { activityStatus: 'INACTIVE' } });
        // Scoring came before archiving, whose league delete cascades to the rosters (#117).
        expect(db.roster.update.mock.invocationCallOrder[0]).toBeLessThan(db.league.deleteMany.mock.invocationCallOrder[0]);
    });

    it("doesn't score the finale twice when computeSeasonFinale already did", async () => {
        db.activeSeasons.findUnique.mockResolvedValue(season({ finaleScoredAt: new Date() }));
        liveSeason();
        expect((await closeSeason('USA', 19)).finale).toBe('already_scored');
        expect(db.seasonFinaleResponse.findMany).not.toHaveBeenCalled();
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it("doesn't archive when finale scoring fails", async () => {
        db.activeSeasons.findUnique.mockResolvedValue(season());
        db.seasonFinaleResponse.findMany.mockResolvedValue([vote]);
        db.roster.findMany.mockResolvedValue([roster()]);
        db.activeSeasons.updateMany.mockResolvedValue({ count: 1 });
        db.roster.update.mockRejectedValue(new Error('db down'));

        await expect(closeSeason('USA', 19)).rejects.toThrow('db down');
        expect(db.league.deleteMany).not.toHaveBeenCalled();
        expect(db.activeSeasons.update).not.toHaveBeenCalled();
    });

    it('route maps the errors and answers 200 with the summary', async () => {
        const call = async (body: object) => { const res = mockRes(); await closeSeasonRoute({ body } as Request, res); return res; };
        expect((await call({ franchise: 'USA' })).status).toHaveBeenCalledWith(400);
        db.activeSeasons.findUnique.mockResolvedValue(season({ endedAt: null }));
        expect((await call({ franchise: 'USA', season: 19 })).status).toHaveBeenCalledWith(409);
        db.activeSeasons.findUnique.mockResolvedValue(season({ finaleScoredAt: new Date() }));
        liveSeason();
        expect((await call({ franchise: 'USA', season: 19 })).status).toHaveBeenCalledWith(200);
    });

    it('updateSeason refuses INACTIVE with 400 and archives nothing', async () => {
        const res = mockRes();
        await updateSeasonRoute({ body: { franchise: 'USA', season: 19, status: 'INACTIVE' }, user: { id: 1, email: 'BOSS@X.COM' } } as never, res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.activeSeasons.update).not.toHaveBeenCalled();
        expect(db.league.deleteMany).not.toHaveBeenCalled();
    });

    it('endOfSeasonUpdate sets endedAt, which enables Close season', async () => {
        db.roster.findMany.mockResolvedValue([roster()]);
        db.queen.findMany.mockResolvedValue(['Shea', 'Bob'].map(name => ({ queenId: queenId(name), name, status: 'ACTIVE', location: '', seasonRecord: { franchise: 'USA', season: 19 } })));
        await endOfSeasonUpdate('USA', 19, 14, ['Shea'], ['Bob']);
        expect(db.activeSeasons.updateMany).toHaveBeenCalledWith({ where: { franchise: 'USA', season: 19 }, data: { endedAt: expect.any(Date) } });
    });

    it('computeSeasonFinale refuses a second run with 409', async () => {
        db.activeSeasons.findUnique.mockResolvedValue(season());
        db.seasonFinaleResponse.findMany.mockResolvedValue([vote]);
        db.roster.findMany.mockResolvedValue([roster()]);
        db.activeSeasons.updateMany.mockResolvedValue({ count: 0 });
        await expect(computeSeasonFinale('USA', 19)).rejects.toBeInstanceOf(AlreadyAppliedError);
        expect(db.roster.update).not.toHaveBeenCalled();

        const res = mockRes();
        await computeSeasonFinaleRoute({ body: { franchise: 'USA', season: 19 } } as Request, res);
        expect(res.status).toHaveBeenCalledWith(409);
    });
});

describe('archiving keeps fan survey data (#120)', () => {
    it('copies surveys and responses to the history tables before deleting them', async () => {
        db.league.findMany.mockResolvedValue([]);
        db.roster.findMany.mockResolvedValue([]);
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.fanSurvey.findMany.mockResolvedValue([{ id: 4, seasonId: SEASON_ID, episode: 1, startDate: new Date('2026-01-01'), endDate: new Date('2026-01-08'), computed: true, runwayTheme: 'Pink' }]);
        db.fanSurveyData.findMany.mockResolvedValue([surveyResponse()]);

        const result = await archiveLeagueSeason(prisma as never, 'USA', 19);

        expect(result).toMatchObject({ archivedSurveys: 1, archivedSurveyResponses: 1 });
        expect(db.fanSurveyHistory.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ originalSurveyId: 4, episode: 1, computed: true, runwayTheme: 'Pink' })], skipDuplicates: true });
        expect(db.fanSurveyDataHistory.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ originalId: 8, originalSurveyId: 4, submittedBy: 'A@X.COM', queenOfTheWeek: 'Shea' })] });
        // Deleting the surveys cascades to their responses and votes; deleting the leagues cascades to the
        // rosters and their episode ledger rows (#117).
        expect(db.fanSurveyDataHistory.createMany.mock.invocationCallOrder[0]).toBeLessThan(db.fanSurvey.deleteMany.mock.invocationCallOrder[0]);
        expect(db.fanSurvey.deleteMany).toHaveBeenCalledWith({ where: { seasonId: SEASON_ID } });
        expect(db.league.deleteMany).toHaveBeenCalledWith({ where: { seasonId: SEASON_ID } });
    });

    it('past-season survey results are read from the history tables', async () => {
        db.fanSurvey.count.mockResolvedValue(0);
        db.fanSurveyHistory.findMany.mockResolvedValue([{ episode: 1 }]);
        db.fanSurveyDataHistory.findMany.mockResolvedValue([
            { episode: 1, queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob' },
        ]);
        expect(await getTalliedFanSurveyResults('USA', 19)).toEqual([
            { episode: 1, queenOfTheWeek: ['Shea'], bottomOfTheWeek: ['Bob'], lipSyncWinner: ['Shea'], bestDressed: ['Shea'], worstDressed: ['Bob'], iconicMoment: [], cringeMoment: [] },
        ]);
        expect(db.fanSurveyData.findMany).not.toHaveBeenCalled();
    });
});
