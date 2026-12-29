import { Request, Response } from 'express';
import { FlatLeague, leagueRow, rosterRow, joinRequestRow, queenFindMany, userFindUnique, userId, pickedNames, SEASON_ID } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import { createLeague } from '../controllers/league.controller';
import { addUserToLeague, requestToJoinLeague } from '../controllers/leagueOps.controller';
import { approveJoinRequest } from '../services/leagueOps.service';
import { isOverFreeLeagueLimit } from '../services/subscription.service';
import { resolveJoinRequestNotifications } from '../services/notification.service';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
        league: { findFirst: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn(), update: jest.fn() },
        leagueMember: { create: jest.fn() },
        user: { findUnique: jest.fn() },
        roster: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
        leagueJoinRequest: {
            findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn(),
        },
        activeSeasons: { findFirst: jest.fn(), findUnique: jest.fn() },
        bracket: { findMany: jest.fn() },
        queen: { findMany: jest.fn() },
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
    league: Record<'findFirst' | 'findUnique' | 'findUniqueOrThrow' | 'create' | 'update', M>;
    leagueMember: { create: M };
    user: { findUnique: M };
    roster: Record<'create' | 'findFirst' | 'update', M>;
    leagueJoinRequest: Record<'findFirst' | 'findUnique' | 'create' | 'updateMany' | 'findUniqueOrThrow', M>;
    activeSeasons: { findFirst: M; findUnique: M };
    bracket: { findMany: M };
    queen: { findMany: M };
};

const OWNER = 'OWNER@X.COM';
const JOINER = 'JOINER@X.COM';
const openLeague: FlatLeague = {
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: OWNER, users: [OWNER],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 2, queenSelectionMode: 'OPEN',
};
const manualLeague: FlatLeague = { ...openLeague, queenSelectionMode: 'MANUAL' };

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: M; json: M };
};

const callCreate = async (body: Record<string, unknown>) => {
    const req = {
        user: { id: 1, email: OWNER },
        body: {
            leagueName: 'Werk Room', users: [], maxPlayers: 8, maxQueensPerTeam: 2,
            teamName: 'Team A', franchise: 'USA', season: 19, ...body,
        },
    } as unknown as Request;
    const res = mockRes();
    await createLeague(req as never, res);
    return res;
};

const callAdd = async (body: Record<string, unknown>) => {
    const req = {
        user: { id: 2, email: JOINER },
        body: { teamName: 'Team B', leagueName: 'Werk Room', franchise: 'USA', season: 19, ...body },
    } as unknown as Request;
    const res = mockRes();
    await addUserToLeague(req as never, res);
    return res;
};

const callRequest = async (body: Record<string, unknown>) => {
    const req = {
        user: { id: 2, email: JOINER },
        body: { leagueName: 'Werk Room', franchise: 'USA', season: 19, teamName: 'Team B', ...body },
    } as unknown as Request;
    const res = mockRes();
    await requestToJoinLeague(req as never, res);
    return res;
};

// A bracket season whose Bracket A holds Shea and Bob: a pick must contain exactly 2 of them.
const useBrackets = () => {
    db.activeSeasons.findFirst.mockResolvedValue({ seasonId: SEASON_ID, franchise: 'USA', season: 19, isUsingBrackets: true });
    db.bracket.findMany.mockResolvedValue([{ bracketName: 'A', queens: [{ name: 'Shea' }, { name: 'Bob' }] }]);
};

beforeEach(() => {
    jest.resetAllMocks();
    (isOverFreeLeagueLimit as M).mockResolvedValue(false);
    db.$transaction.mockImplementation(async (arg: unknown) =>
        Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma));
    db.league.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
    db.league.findUniqueOrThrow.mockResolvedValue(leagueRow(openLeague));
    db.league.update.mockResolvedValue({});
    db.user.findUnique.mockImplementation(userFindUnique);
    db.roster.create.mockResolvedValue(rosterRow({ recordId: 9, leagueName: 'Werk Room', username: JOINER, teamName: 'Team B', franchise: 'USA', season: 19, queens: [], currentPoints: 0, pointUpdates: [] }));
    db.leagueJoinRequest.create.mockResolvedValue(joinRequestRow({ id: 7, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: JOINER, teamName: 'Team B', queens: [], status: 'PENDING' }));
    db.leagueJoinRequest.findFirst.mockResolvedValue(null);
    db.activeSeasons.findFirst.mockResolvedValue({ seasonId: SEASON_ID, franchise: 'USA', season: 19, isUsingBrackets: false });
    db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
    db.bracket.findMany.mockResolvedValue([]);
    db.queen.findMany.mockImplementation(queenFindMany);
});

describe('createLeague queenSelectionMode', () => {
    it('createLeague with no mode stores OPEN and the owner\'s queens', async () => {
        const res = await callCreate({ queens: ['Shea', 'Bob'] });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.league.create.mock.calls[0][0].data).toMatchObject({ queenSelectionMode: 'OPEN' });
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual(['Shea', 'Bob']);
    });

    it('createLeague MANUAL with no queens creates the league and an empty owner roster', async () => {
        const res = await callCreate({ queenSelectionMode: 'MANUAL' });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.league.create.mock.calls[0][0].data).toMatchObject({ queenSelectionMode: 'MANUAL' });
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual([]);
    });

    it('createLeague MANUAL with queens: [] also creates an empty owner roster', async () => {
        const res = await callCreate({ queenSelectionMode: 'MANUAL', queens: [] });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual([]);
    });

    it.each([[['Shea']], ['Shea'], [null]])('createLeague MANUAL rejects queens (%p)', async (queens) => {
        const res = await callCreate({ queenSelectionMode: 'MANUAL', queens });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.league.create).not.toHaveBeenCalled();
    });

    it('createLeague rejects an unknown queenSelectionMode', async () => {
        const res = await callCreate({ queenSelectionMode: 'DRAFT', queens: ['Shea'] });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ Error: "queenSelectionMode must be 'OPEN' or 'MANUAL'" });
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.league.create).not.toHaveBeenCalled();
    });
});

describe('OPEN leagues keep the existing registration rules', () => {
    beforeEach(() => db.league.findFirst.mockResolvedValue(leagueRow(openLeague)));

    it('OPEN addUserToLeague still runs bracket validation and stores the sent queens', async () => {
        useBrackets();
        const bad = await callAdd({ queens: ['Shea', 'Naomi'] });
        expect(db.activeSeasons.findFirst).toHaveBeenCalled();
        expect(bad.status).toHaveBeenCalledWith(400);
        expect(db.roster.create).not.toHaveBeenCalled();

        db.activeSeasons.findFirst.mockResolvedValue({ seasonId: SEASON_ID, franchise: 'USA', season: 19, isUsingBrackets: false });
        const ok = await callAdd({ queens: ['Shea', 'Naomi'] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual(['Shea', 'Naomi']);
    });

    it('OPEN requestToJoinLeague still runs bracket validation and stores the sent queens', async () => {
        useBrackets();
        const bad = await callRequest({ queens: ['Shea', 'Naomi'] });
        expect(bad.status).toHaveBeenCalledWith(400);
        expect(db.leagueJoinRequest.create).not.toHaveBeenCalled();

        const ok = await callRequest({ queens: ['Shea', 'Bob'] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(pickedNames(db.leagueJoinRequest.create.mock.calls[0][0].data)).toEqual(['Shea', 'Bob']);
    });
});

describe('MANUAL leagues register without queens', () => {
    beforeEach(() => {
        db.league.findFirst.mockResolvedValue(leagueRow(manualLeague));
        db.league.findUnique.mockResolvedValue(leagueRow(manualLeague));
    });

    it.each([[{ queens: [] }], [{}]])('MANUAL addUserToLeague with no queens stores an empty roster and skips brackets (%p)', async (body) => {
        useBrackets();
        const res = await callAdd(body);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual([]);
        expect(db.activeSeasons.findFirst).not.toHaveBeenCalled();
    });

    it.each([[['Shea']], ['Shea']])('MANUAL addUserToLeague rejects queens (%p)', async (queens) => {
        const res = await callAdd({ queens });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.leagueMember.create).not.toHaveBeenCalled();
        expect(db.roster.create).not.toHaveBeenCalled();
    });

    it('MANUAL requestToJoinLeague stores queens: [] and rejects queens', async () => {
        const ok = await callRequest({ queens: [] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(pickedNames(db.leagueJoinRequest.create.mock.calls[0][0].data)).toEqual([]);

        for (const queens of [['Shea'], 'Shea']) {
            db.leagueJoinRequest.create.mockClear();
            const bad = await callRequest({ queens });
            expect(bad.status).toHaveBeenCalledWith(400);
            expect(db.leagueJoinRequest.create).not.toHaveBeenCalled();
        }
    });

    it('approveJoinRequest in a MANUAL league creates the roster with no queens', async () => {
        const request = {
            id: 7, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: JOINER,
            teamName: 'Team B', queens: ['Shea'], status: 'PENDING',
        };
        db.leagueJoinRequest.findUnique.mockResolvedValue(joinRequestRow(request));
        db.leagueJoinRequest.updateMany.mockResolvedValue({ count: 1 });
        db.leagueJoinRequest.findUniqueOrThrow.mockResolvedValue(joinRequestRow({ ...request, status: 'APPROVED' }));

        await approveJoinRequest(7, OWNER);

        expect(db.roster.create).toHaveBeenCalledTimes(1);
        expect(db.roster.create.mock.calls[0][0].data).toMatchObject({ userId: userId(JOINER) });
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual([]);
        // The owner's "wants to join" notification is closed server-side, whatever route approved it.
        expect(resolveJoinRequestNotifications).toHaveBeenCalledWith(7);
    });
});
