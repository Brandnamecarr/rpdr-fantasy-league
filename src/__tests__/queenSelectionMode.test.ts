import { Request, Response } from 'express';
import { League } from '@prisma/client';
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
        league: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
        roster: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
        leagueJoinRequest: {
            findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn(),
        },
        activeSeasons: { findFirst: jest.fn() },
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
    league: Record<'findFirst' | 'findUnique' | 'create' | 'update', M>;
    roster: Record<'create' | 'findFirst' | 'update', M>;
    leagueJoinRequest: Record<'findFirst' | 'findUnique' | 'create' | 'updateMany' | 'findUniqueOrThrow', M>;
    activeSeasons: { findFirst: M };
    bracket: { findMany: M };
    queen: { findMany: M };
};

const OWNER = 'OWNER@X.COM';
const JOINER = 'JOINER@X.COM';
const openLeague: League = {
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: OWNER, users: [OWNER],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 2, queenSelectionMode: 'OPEN',
};
const manualLeague: League = { ...openLeague, queenSelectionMode: 'MANUAL' };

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
    db.activeSeasons.findFirst.mockResolvedValue({ franchise: 'USA', season: 19, isUsingBrackets: true });
    db.bracket.findMany.mockResolvedValue([{ bracketName: 'A', queens: ['Shea', 'Bob'] }]);
};

beforeEach(() => {
    jest.resetAllMocks();
    (isOverFreeLeagueLimit as M).mockResolvedValue(false);
    db.$transaction.mockImplementation(async (arg: unknown) =>
        Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma));
    db.league.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
    db.league.update.mockResolvedValue({});
    db.roster.create.mockImplementation(async ({ data }: { data: object }) => ({ recordId: 9, ...data }));
    db.leagueJoinRequest.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 7, ...data }));
    db.leagueJoinRequest.findFirst.mockResolvedValue(null);
    db.activeSeasons.findFirst.mockResolvedValue({ franchise: 'USA', season: 19, isUsingBrackets: false });
    db.bracket.findMany.mockResolvedValue([]);
    db.queen.findMany.mockImplementation(async ({ where }: { where: { name: { in: string[] } } }) =>
        where.name.in.map(name => ({ name })));
});

describe('createLeague queenSelectionMode', () => {
    it('createLeague with no mode stores OPEN and the owner\'s queens', async () => {
        const res = await callCreate({ queens: ['Shea', 'Bob'] });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.league.create.mock.calls[0][0].data).toMatchObject({ queenSelectionMode: 'OPEN' });
        expect(db.roster.create.mock.calls[0][0].data).toMatchObject({ queens: ['Shea', 'Bob'] });
    });

    it('createLeague MANUAL with no queens creates the league and an empty owner roster', async () => {
        const res = await callCreate({ queenSelectionMode: 'MANUAL' });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.league.create.mock.calls[0][0].data).toMatchObject({ queenSelectionMode: 'MANUAL' });
        expect(db.roster.create.mock.calls[0][0].data.queens).toEqual([]);
    });

    it('createLeague MANUAL with queens: [] also creates an empty owner roster', async () => {
        const res = await callCreate({ queenSelectionMode: 'MANUAL', queens: [] });

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.roster.create.mock.calls[0][0].data.queens).toEqual([]);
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
    beforeEach(() => db.league.findFirst.mockResolvedValue(openLeague));

    it('OPEN addUserToLeague still runs bracket validation and stores the sent queens', async () => {
        useBrackets();
        const bad = await callAdd({ queens: ['Shea', 'Naomi'] });
        expect(db.activeSeasons.findFirst).toHaveBeenCalled();
        expect(bad.status).toHaveBeenCalledWith(400);
        expect(db.roster.create).not.toHaveBeenCalled();

        db.activeSeasons.findFirst.mockResolvedValue({ franchise: 'USA', season: 19, isUsingBrackets: false });
        const ok = await callAdd({ queens: ['Shea', 'Naomi'] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(db.roster.create.mock.calls[0][0].data.queens).toEqual(['Shea', 'Naomi']);
    });

    it('OPEN requestToJoinLeague still runs bracket validation and stores the sent queens', async () => {
        useBrackets();
        const bad = await callRequest({ queens: ['Shea', 'Naomi'] });
        expect(bad.status).toHaveBeenCalledWith(400);
        expect(db.leagueJoinRequest.create).not.toHaveBeenCalled();

        const ok = await callRequest({ queens: ['Shea', 'Bob'] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(db.leagueJoinRequest.create.mock.calls[0][0].data.queens).toEqual(['Shea', 'Bob']);
    });
});

describe('MANUAL leagues register without queens', () => {
    beforeEach(() => db.league.findFirst.mockResolvedValue(manualLeague));

    it.each([[{ queens: [] }], [{}]])('MANUAL addUserToLeague with no queens stores an empty roster and skips brackets (%p)', async (body) => {
        useBrackets();
        const res = await callAdd(body);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.roster.create.mock.calls[0][0].data.queens).toEqual([]);
        expect(db.activeSeasons.findFirst).not.toHaveBeenCalled();
    });

    it.each([[['Shea']], ['Shea']])('MANUAL addUserToLeague rejects queens (%p)', async (queens) => {
        const res = await callAdd({ queens });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.update).not.toHaveBeenCalled();
        expect(db.roster.create).not.toHaveBeenCalled();
    });

    it('MANUAL requestToJoinLeague stores queens: [] and rejects queens', async () => {
        const ok = await callRequest({ queens: [] });
        expect(ok.status).toHaveBeenCalledWith(201);
        expect(db.leagueJoinRequest.create.mock.calls[0][0].data.queens).toEqual([]);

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
            teamName: 'Team B', queens: ['Shea'], status: 'PENDING', createdAt: new Date(), updatedAt: new Date(),
        };
        db.leagueJoinRequest.findUnique.mockResolvedValue(request);
        db.leagueJoinRequest.updateMany.mockResolvedValue({ count: 1 });
        db.leagueJoinRequest.findUniqueOrThrow.mockResolvedValue({ ...request, status: 'APPROVED' });

        await approveJoinRequest(7, OWNER);

        expect(db.roster.create).toHaveBeenCalledTimes(1);
        expect(db.roster.create.mock.calls[0][0].data).toMatchObject({ username: JOINER, queens: [] });
        // The owner's "wants to join" notification is closed server-side, whatever route approved it.
        expect(resolveJoinRequestNotifications).toHaveBeenCalledWith(7);
    });
});
