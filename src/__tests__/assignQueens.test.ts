import { Response } from 'express';
import { FlatLeague, FlatRoster, leagueRow, rosterRow, rosterUpdateFrom, queenFindMany, queenRows, queenId, SEASON_ID } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import { assignQueens } from '../controllers/leagueOps.controller';
import { weeklyUpdate } from '../services/leagueOps.service';
import { AuthRequest, AssignQueensBody } from '../types/api-types';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
        league: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
        roster: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
        queen: { findMany: jest.fn(), updateMany: jest.fn() },
        rosterQueen: { findFirst: jest.fn(), deleteMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn(), findFirst: jest.fn() },
        episodeResult: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn() },
        episodeRosterScore: { create: jest.fn() },
        bracket: { findFirst: jest.fn(), findMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/subscription.service', () => ({ isOverFreeLeagueLimit: jest.fn() }));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));

type M = jest.Mock;
const db = prisma as unknown as {
    $transaction: M;
    $queryRaw: M;
    league: Record<'findFirst' | 'findUnique' | 'create' | 'update', M>;
    roster: Record<'create' | 'findMany' | 'findFirst' | 'update', M>;
    queen: Record<'findMany' | 'updateMany', M>;
    rosterQueen: Record<'findFirst' | 'deleteMany', M>;
    activeSeasons: { findUnique: M };
    episodeResult: { findUnique: M; findUniqueOrThrow: M; create: M };
};

const OWNER = 'OWNER@X.COM';
const MEMBER = 'MEMBER@X.COM';
const league: FlatLeague = {
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: OWNER, users: [OWNER, MEMBER],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'MANUAL',
};
const memberRoster: FlatRoster = {
    recordId: 2, leagueName: 'Werk Room', username: MEMBER, teamName: 'Team B', franchise: 'USA', season: 19,
    queens: ['Bob'], currentPoints: 120, pointUpdates: [60, 60],
};

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: M; json: M };
};

const call = async (caller: string, body: Record<string, unknown>) => {
    const req = { user: { id: 1, email: caller }, body } as unknown as AuthRequest<AssignQueensBody>;
    const res = mockRes();
    await assignQueens(req, res);
    return res;
};

const body = (overrides: Record<string, unknown> = {}) =>
    ({ leagueName: 'Werk Room', franchise: 'USA', season: 19, username: MEMBER, queens: ['Shea', 'Bob'], ...overrides });

let order: string[];
beforeEach(() => {
    jest.resetAllMocks();
    order = [];
    db.$transaction.mockImplementation(async (arg: unknown) =>
        Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma));
    db.league.findFirst.mockResolvedValue(leagueRow(league));
    db.queen.findMany.mockImplementation(queenFindMany);
    db.$queryRaw.mockImplementation(async () => { order.push('lock'); return [{ id: 1 }]; });
    // The member's roster, then the conflict lookup on RosterQueen (none by default).
    db.roster.findFirst.mockImplementation(async () => { order.push('findFirst'); return rosterRow(memberRoster); });
    db.rosterQueen.findFirst.mockImplementation(async () => { order.push('conflict'); return null; });
    // The update replaces the queens: answer with the queens it creates.
    db.roster.update.mockImplementation(async ({ data }: { data: { queens: { create: { queenId: number }[] } } }) => {
        const byId = new Map(['Shea', 'Bob'].map(name => [queenId(name), name]));
        return rosterRow({ ...memberRoster, queens: data.queens.create.map(q => byId.get(q.queenId)!) });
    });
});

describe('PUT /leagueOps/assignQueens', () => {
    it('returns 403 for a caller who is not the owner', async () => {
        const res = await call(MEMBER, body());

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ Error: 'Only the league owner can assign queens' });
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns 400 for an OPEN league', async () => {
        db.league.findFirst.mockResolvedValue(leagueRow({ ...league, queenSelectionMode: 'OPEN' }));
        const res = await call(OWNER, body());

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns 409 when a queen is on another roster', async () => {
        db.rosterQueen.findFirst.mockResolvedValue({ rosterId: 3, queenId: queenId('Shea'), position: 1 });
        const res = await call(OWNER, body({ queens: ['Shea'] }));

        expect(res.status).toHaveBeenCalledWith(409);
        expect(db.roster.update).not.toHaveBeenCalled();
        expect(db.rosterQueen.deleteMany).not.toHaveBeenCalled();
        const conflictWhere = db.rosterQueen.findFirst.mock.calls[0][0].where;
        expect(conflictWhere).toEqual({ queenId: { in: [queenId('Shea')] }, roster: { leagueId: 1, recordId: { not: 2 } } });
    });

    it('locks the league row before checking for conflicts', async () => {
        const res = await call(OWNER, body());

        expect(res.status).toHaveBeenCalledWith(200);
        expect(order).toEqual(['lock', 'findFirst', 'conflict']);
    });

    it('returns 404 when the member has no roster', async () => {
        db.roster.findFirst.mockReset().mockResolvedValue(null);
        const res = await call(OWNER, body());

        expect(res.status).toHaveBeenCalledWith(404);
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns 404 when the league does not exist', async () => {
        db.league.findFirst.mockResolvedValue(null);
        const res = await call(OWNER, body());

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({ Error: 'League not found' });
    });

    it('returns 400 for a queen outside the season', async () => {
        db.queen.findMany.mockResolvedValue(queenRows(['Bob']));
        const res = await call(OWNER, body({ queens: ['Shea', 'Bob'] }));

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ Error: "Every queen must be from this league's franchise and season" });
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it.each([
        ['queens is a string', { queens: 'Shea' }],
        ['queens has duplicates', { queens: ['Shea', 'Shea'] }],
        ['username is missing', { username: undefined }],
        ['a queen name is empty', { queens: [''] }],
        ['franchise is missing', { franchise: undefined }],
        ['season is missing', { season: undefined }],
    ])('returns 400 for a bad body (%s)', async (_label, overrides) => {
        const res = await call(OWNER, body(overrides));

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.findFirst).not.toHaveBeenCalled();
    });

    it('normalizes the caller and member emails', async () => {
        const res = await call('owner@x.com', body({ username: 'member@x.com' }));

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.roster.findFirst.mock.calls[0][0].where).toEqual({ leagueId: 1, user: { email: MEMBER } });
    });

    it('replaces only the queens and keeps the points', async () => {
        const res = await call(OWNER, body());

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.roster.update).toHaveBeenCalledTimes(1);
        // The roster's queen rows are replaced, in the order given (#117).
        expect(db.rosterQueen.deleteMany).toHaveBeenCalledWith({ where: { rosterId: 2 } });
        expect(db.roster.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { recordId: 2 },
            data: { queens: { create: [{ queenId: queenId('Shea'), position: 1 }, { queenId: queenId('Bob'), position: 2 }] } },
        }));
        expect(res.json.mock.calls[0][0]).toMatchObject({ queens: ['Shea', 'Bob'], currentPoints: 120, pointUpdates: [60, 60] });
    });

    it('allows an empty list to clear a roster', async () => {
        const res = await call(OWNER, body({ queens: [] }));

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.queen.findMany).not.toHaveBeenCalled();
        expect(db.rosterQueen.deleteMany).toHaveBeenCalledWith({ where: { rosterId: 2 } });
        expect(db.roster.update).toHaveBeenCalledWith(expect.objectContaining({ where: { recordId: 2 }, data: { queens: { create: [] } } }));
    });
});

describe('weekly scoring with an unassigned roster', () => {
    it('weeklyUpdate scores a roster with no queens as 0', async () => {
        const unassigned: FlatRoster = {
            recordId: 5, leagueName: 'Werk Room', username: MEMBER, teamName: 'Team B', franchise: 'USA', season: 19,
            queens: [], currentPoints: 40, pointUpdates: [],
        };
        db.roster.findMany.mockResolvedValue([rosterRow(unassigned)]);
        db.roster.update.mockReset().mockImplementation(rosterUpdateFrom([unassigned]));
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.episodeResult.findUniqueOrThrow.mockResolvedValue({ id: 30 });
        db.episodeResult.findUnique.mockResolvedValue(null);
        db.episodeResult.create.mockResolvedValue({});
        db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));

        const result = await weeklyUpdate('USA', 19, 1, ['Shea'], false, [], [], [], [], [], []);

        expect(result).not.toBeNull();
        expect(result).toEqual([expect.objectContaining({ recordId: 5, queens: [], currentPoints: 40, pointUpdates: [0] })]);
        expect(db.roster.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { recordId: 5 },
            data: { currentPoints: { set: 40 }, pointUpdates: { push: 0 } },
        }));
    });
});
