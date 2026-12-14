import { Request, Response } from 'express';
import { League } from '@prisma/client';
import prisma from '../db/prisma.client';
import { createLeague, getLeaguesByUser, getInactiveLeaguesByUser } from '../controllers/league.controller';
import { addUserToLeague } from '../controllers/leagueOps.controller';
import { getUserRecord } from '../controllers/user.controller';
import { approveJoinRequest, validateQueenSelection } from '../services/leagueOps.service';
import * as leagueService from '../services/league.service';
import * as userService from '../services/user.service';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
        roster: { create: jest.fn() },
        leagueJoinRequest: { findUnique: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
        activeSeasons: { findFirst: jest.fn() },
        bracket: { findMany: jest.fn() },
        queen: { findMany: jest.fn() },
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
    league: Record<'findFirst' | 'create' | 'update', M>;
    roster: { create: M };
    leagueJoinRequest: Record<'findUnique' | 'updateMany' | 'findUniqueOrThrow', M>;
    activeSeasons: { findFirst: M };
    bracket: { findMany: M };
    queen: { findMany: M };
};

const CALLER = 'CALLER@X.COM';
const OTHER = 'OTHER@X.COM';
const openLeague = (overrides: Partial<League> = {}): League => ({
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: CALLER, users: [CALLER],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'OPEN', ...overrides,
});

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: M; json: M };
};
const authed = (extra: Record<string, unknown>) =>
    ({ user: { id: 1, email: CALLER }, ...extra }) as unknown as Request;

// Three brackets of three queens each.
const useBrackets = () => {
    db.activeSeasons.findFirst.mockResolvedValue({ isUsingBrackets: true });
    db.bracket.findMany.mockResolvedValue([
        { bracketName: 'A', queens: ['A1', 'A2', 'A3'] },
        { bracketName: 'B', queens: ['B1', 'B2', 'B3'] },
        { bracketName: 'C', queens: ['C1', 'C2', 'C3'] },
    ]);
};

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation(async (arg: unknown) =>
        Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma));
    db.league.create.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
    db.league.update.mockResolvedValue({});
    db.roster.create.mockImplementation(async ({ data }: { data: object }) => ({ recordId: 9, ...data }));
    db.activeSeasons.findFirst.mockResolvedValue({ isUsingBrackets: false });
    db.bracket.findMany.mockResolvedValue([]);
    db.queen.findMany.mockImplementation(async ({ where }: { where: { name: { in: string[] } } }) =>
        where.name.in.map(name => ({ name })));
});

describe('identity comes from the JWT (#105)', () => {
    it('getLeaguesByUser and getInactiveLeaguesByUser ignore the email query param', async () => {
        const byUser = jest.spyOn(leagueService, 'getLeaguesByUser').mockResolvedValue([]);
        const inactive = jest.spyOn(leagueService, 'getInactiveLeaguesByUser').mockResolvedValue([]);

        await getLeaguesByUser(authed({ query: { email: OTHER } }) as never, mockRes());
        await getInactiveLeaguesByUser(authed({ query: { email: OTHER } }) as never, mockRes());

        expect(byUser).toHaveBeenCalledWith(CALLER);
        expect(inactive).toHaveBeenCalledWith(CALLER);
    });

    it('getUserRecord ignores the email query param', async () => {
        const record = jest.spyOn(userService, 'getUserRecord').mockResolvedValue({} as never);

        await getUserRecord(authed({ query: { email: OTHER } }) as never, mockRes());

        expect(record).toHaveBeenCalledWith(CALLER);
    });

    it('createLeague makes the caller the owner whatever owner the body sends', async () => {
        const res = mockRes();
        await createLeague(authed({ body: {
            leagueName: 'Werk Room', owner: OTHER, users: [], maxPlayers: 8, maxQueensPerTeam: 1,
            teamName: 'Team', franchise: 'USA', season: 19, queens: ['Shea'],
        } }) as never, res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.league.create.mock.calls[0][0].data).toMatchObject({ owner: CALLER, users: [CALLER] });
    });

    it('addUserToLeague adds the caller, not the username in the body', async () => {
        db.league.findFirst.mockResolvedValue(openLeague({ owner: OTHER, users: [OTHER], maxQueensPerTeam: 1 }));
        const res = mockRes();

        await addUserToLeague(authed({ body: {
            username: OTHER, teamName: 'Team', leagueName: 'Werk Room', queens: ['Shea'], franchise: 'USA', season: 19,
        } }) as never, res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(db.roster.create.mock.calls[0][0].data).toMatchObject({ username: CALLER });
    });
});

describe('maxQueensPerTeam is the exact queen count (#56)', () => {
    it('regular season: exactly X queens', async () => {
        expect(await validateQueenSelection('USA', 19, 3, ['A', 'B', 'C'])).toBeNull();
        expect(await validateQueenSelection('USA', 19, 3, ['A', 'B'])).toMatch(/exactly 3/);
        expect(await validateQueenSelection('USA', 19, 3, ['A', 'B', 'C', 'D'])).toMatch(/exactly 3/);
    });

    it('regular season: rejects names that are not queens of that franchise and season', async () => {
        db.queen.findMany.mockResolvedValue([{ name: 'A' }, { name: 'B' }]);
        expect(await validateQueenSelection('USA', 19, 3, ['A', 'B', 'Not A Queen'])).toMatch(/Unknown queen\(s\) for USA season 19: Not A Queen/);
        expect(db.queen.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { franchise: 'USA', season: 19, name: { in: ['A', 'B', 'Not A Queen'] } },
        }));
    });

    it('rejects duplicate queens and non-lists', async () => {
        expect(await validateQueenSelection('USA', 19, 2, ['A', 'A'])).toMatch(/once/);
        expect(await validateQueenSelection('USA', 19, 2, 'A')).toMatch(/list/);
    });

    it('bracket season: exactly X from every bracket, nothing outside the brackets', async () => {
        useBrackets();
        expect(await validateQueenSelection('USA', 19, 2, ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'])).toBeNull();
        expect(await validateQueenSelection('USA', 19, 2, ['A1', 'A2', 'B1', 'B2', 'C1'])).toMatch(/Bracket C/);
        expect(await validateQueenSelection('USA', 19, 2, ['A1', 'A2', 'A3', 'B1', 'B2', 'C1', 'C2'])).toMatch(/Bracket A/);
        expect(await validateQueenSelection('USA', 19, 2, ['A1', 'A2', 'B1', 'B2', 'C1', 'C2', 'X'])).toMatch(/brackets/);
    });

    it('createLeague (OPEN) returns 400 when the owner picks the wrong number', async () => {
        const res = mockRes();
        await createLeague(authed({ body: {
            leagueName: 'Werk Room', users: [], maxPlayers: 8, maxQueensPerTeam: 3,
            teamName: 'Team', franchise: 'USA', season: 19, queens: ['A', 'B'],
        } }) as never, res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.create).not.toHaveBeenCalled();
    });

    it('createLeague (MANUAL) needs no queens', async () => {
        const res = mockRes();
        await createLeague(authed({ body: {
            leagueName: 'Werk Room', users: [], maxPlayers: 8, maxQueensPerTeam: 3,
            teamName: 'Team', franchise: 'USA', season: 19, queenSelectionMode: 'MANUAL',
        } }) as never, res);

        expect(res.status).toHaveBeenCalledWith(201);
    });

    it('createLeague rejects a maxQueensPerTeam below 1', async () => {
        const res = mockRes();
        await createLeague(authed({ body: {
            leagueName: 'Werk Room', users: [], maxPlayers: 8, maxQueensPerTeam: 0,
            teamName: 'Team', franchise: 'USA', season: 19, queenSelectionMode: 'MANUAL',
        } }) as never, res);

        expect(res.status).toHaveBeenCalledWith(400);
    });

    it('approveJoinRequest rejects a stored OPEN pick with the wrong count', async () => {
        db.leagueJoinRequest.findUnique.mockResolvedValue({
            id: 7, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: OTHER,
            teamName: 'Team', queens: ['A', 'B'], status: 'PENDING',
        });
        db.league.findFirst.mockResolvedValue(openLeague());

        await expect(approveJoinRequest(7, CALLER)).rejects.toThrow('INVALID_QUEENS');
        expect(db.leagueJoinRequest.updateMany).not.toHaveBeenCalled();
    });
});
