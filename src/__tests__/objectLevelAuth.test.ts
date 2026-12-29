import { Response, Router } from 'express';
import prisma from '../db/prisma.client';
import * as leagueController from '../controllers/league.controller';
import * as leagueOpsController from '../controllers/leagueOps.controller';
import * as userController from '../controllers/user.controller';
import * as userService from '../services/user.service';
import { assertCanViewLeague } from '../services/league.service';
import { requireAdmin } from '../util/credentials/TokenManager';
import { sendNotification } from '../workflows/sendNotification';
import activeSeasonsRoutes from '../routes/activeSeasons.routes';
import leagueRoutes from '../routes/league.routes';
import leagueOpsRoutes from '../routes/leagueOps.routes';
import userRoutes from '../routes/user.routes';
import { FlatLeague, leagueRow as relLeague, leagueView, rosterRow as relRoster, rosterView, joinRequestRow, SEASON_ID } from './helpers/relationRows';

// Doc: #169: object-level authorization. Admin-only reads, members-only league reads, no emails on the
// Doc: Leaderboard, GET /league/isLeagueNameTaken, and the removal of POST /users/getDisplayNames.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
        leagueHistory: { findFirst: jest.fn() },
        roster: { findMany: jest.fn() },
        rosterHistory: { findMany: jest.fn() },
        user: { findUnique: jest.fn(), findMany: jest.fn() },
        leagueJoinRequest: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));
jest.mock('cheerio', () => ({}));

type M = jest.Mock;
const db = prisma as unknown as {
    $transaction: M;
    league: Record<'findFirst' | 'findUnique' | 'findMany', M>;
    leagueHistory: { findFirst: M };
    roster: { findMany: M };
    rosterHistory: { findMany: M };
    user: Record<'findUnique' | 'findMany', M>;
    leagueJoinRequest: Record<'findUnique' | 'update' | 'updateMany', M>;
};

const OWNER = 'OWNER@X.COM';
const MEMBER = 'MEMBER@X.COM';
const STRANGER = 'STRANGER@X.COM';
const ADMIN = 'ADMIN@X.COM';
const GHOST = 'GHOST@X.COM';
const KEY = { leagueName: 'Werk Room', franchise: 'USA', season: 19 };
// A league found by its key (#116), through its season (#117).
const KEY_WHERE = { leagueName: 'Werk Room', seasonRecord: { franchise: 'USA', season: 19 } };
const flatLeague = (users = [OWNER, MEMBER]): FlatLeague =>
    ({ id: 4, ...KEY, owner: OWNER, users, maxPlayers: 8, maxQueensPerTeam: 3, queenSelectionMode: 'MANUAL' });
// The league as the database returns it, and as the API answers with it.
const leagueRow = relLeague(flatLeague());
const leagueBody = leagueView(flatLeague());
const flatRoster = (username: string, recordId: number) => ({
    recordId, leagueId: 4, ...KEY, username, teamName: `Team ${recordId}`, queens: [], currentPoints: 10 * recordId, pointUpdates: [],
});
const rosterRow = (username: string, recordId: number) => relRoster(flatRoster(username, recordId));
// An archived roster: a RosterHistory row, whose season is a relation (#117).
const historyRow = (username: string, recordId: number) => {
    const { leagueId: _l, franchise, season, ...rest } = flatRoster(username, recordId);
    return { ...rest, seasonId: SEASON_ID, seasonRecord: { franchise, season } };
};
const archived = { owner: OWNER, users: [OWNER, MEMBER], seasonId: SEASON_ID };

const mockRes = () => {
    const res = {} as Response & { status: M; json: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
type Handler = (req: never, res: Response) => Promise<unknown>;
const call = async (handler: unknown, email: string, body: object = {}, query: object = {}) => {
    const res = mockRes();
    await (handler as Handler)({ user: { id: 1, email }, body, query, method: 'GET', originalUrl: '/x' } as never, res);
    return res;
};
// Doc: Only ADMIN is a User.isAdmin account; everyone else's lookup says false.
const adminLookup = () => db.user.findUnique.mockImplementation(async ({ where }: { where: { email: string } }) =>
    ({ isAdmin: where.email === ADMIN }));
const routeHandlers = (router: unknown, path: string, method?: string) =>
    (router as Router).stack
        .find(l => l.route?.path === path && (!method || (l.route as unknown as { methods: Record<string, boolean> }).methods[method]))
        ?.route?.stack.map(s => s.handle);

beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    db.user.findMany.mockResolvedValue([]);
    adminLookup();
});

describe('admin-only routes (#169)', () => {
    it.each([
        ['POST /activeSeason/updateSeason', activeSeasonsRoutes, '/updateSeason'],
        ['GET /league/getAllLeagues', leagueRoutes, '/getAllLeagues'],
        ['GET /leagueOps/getAllRosters', leagueOpsRoutes, '/getAllRosters'],
    ])('%s is mounted behind requireAdmin', (_label, router, path) => {
        expect(routeHandlers(router, path)).toContain(requireAdmin);
    });

    it('requireAdmin answers 403 to a non-admin', async () => {
        const next = jest.fn();
        const res = mockRes();
        await requireAdmin({ user: { id: 2, email: STRANGER }, method: 'GET', originalUrl: '/league/getAllLeagues' } as never, res, next);
        expect(res.status).toHaveBeenCalledWith(403);
        expect(next).not.toHaveBeenCalled();
    });

    it('requireAdmin passes a User.isAdmin caller', async () => {
        const next = jest.fn();
        const res = mockRes();
        await requireAdmin({ user: { id: 3, email: ADMIN }, method: 'GET', originalUrl: '/league/getAllLeagues' } as never, res, next);
        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
    });

    it('requireAdmin passes an ADMIN_EMAIL address without a lookup', async () => {
        const saved = process.env.ADMIN_EMAIL;
        process.env.ADMIN_EMAIL = 'boss@x.com';
        try {
            let run: Promise<void> = Promise.resolve();
            const next = jest.fn();
            const res = mockRes();
            let isolatedDb: typeof db | undefined;
            jest.isolateModules(() => {
                // Doc: TokenManager reads ADMIN_EMAIL when it loads, so load a fresh copy after setting it.
                const tm = require('../util/credentials/TokenManager') as typeof import('../util/credentials/TokenManager');
                isolatedDb = (require('../db/prisma.client') as { default: typeof db }).default;
                run = tm.requireAdmin({ user: { id: 1, email: 'BOSS@X.COM' }, method: 'POST', originalUrl: '/activeSeason/updateSeason' } as never, res, next) as unknown as Promise<void>;
            });
            await run;
            expect(next).toHaveBeenCalled();
            expect(res.status).not.toHaveBeenCalled();
            expect(isolatedDb!.user.findUnique).not.toHaveBeenCalled();
            expect(db.user.findUnique).not.toHaveBeenCalled();
        } finally {
            if (saved === undefined) delete process.env.ADMIN_EMAIL;
            else process.env.ADMIN_EMAIL = saved;
        }
    });

    it('requireAdmin returns 500 when the admin lookup fails', async () => {
        db.user.findUnique.mockRejectedValue(new Error('db down'));
        const next = jest.fn();
        const res = mockRes();
        await requireAdmin({ user: { id: 2, email: STRANGER }, method: 'GET', originalUrl: '/leagueOps/getAllRosters' } as never, res, next);
        expect(res.status).toHaveBeenCalledWith(500);
        expect(next).not.toHaveBeenCalled();
    });

    it('admin calls of getAllLeagues and getAllRosters return 200', async () => {
        db.league.findMany.mockResolvedValue([leagueRow]);
        db.roster.findMany.mockResolvedValue([rosterRow(OWNER, 1)]);

        const leagues = await call(leagueController.getAllLeagues, ADMIN);
        expect(leagues.status).toHaveBeenCalledWith(200);
        expect(leagues.json).toHaveBeenCalledWith([leagueBody]);

        const rosters = await call(leagueOpsController.getAllRosters, ADMIN);
        expect(rosters.status).toHaveBeenCalledWith(200);
        expect(rosters.json).toHaveBeenCalledWith([rosterView(flatRoster(OWNER, 1))]);
    });
});

describe('GET /league/isLeagueNameTaken (#169)', () => {
    it('isLeagueNameTaken returns { taken: true } for a used name and nothing else', async () => {
        db.league.findFirst.mockResolvedValue({ id: 4 });
        const res = await call(leagueController.isLeagueNameTaken, STRANGER, {}, { ...KEY, season: '19' });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ taken: true });
        expect(res.json.mock.calls[0][0]).toEqual({ taken: true });
        expect(db.league.findFirst).toHaveBeenCalledWith({ where: KEY_WHERE, select: { id: true } });
    });

    it('isLeagueNameTaken returns { taken: false } for a free name', async () => {
        db.league.findFirst.mockResolvedValue(null);
        const res = await call(leagueController.isLeagueNameTaken, STRANGER, {}, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json.mock.calls[0][0]).toEqual({ taken: false });
    });

    it('isLeagueNameTaken returns 400 without franchise or season', async () => {
        const res = await call(leagueController.isLeagueNameTaken, STRANGER, {}, { leagueName: 'Werk Room' });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.findFirst).not.toHaveBeenCalled();
    });

    it('GET /league/isLeagueNameTaken is mounted', () => {
        expect(routeHandlers(leagueRoutes, '/isLeagueNameTaken', 'get')).toContain(leagueController.isLeagueNameTaken);
    });
});

describe('POST /leagueOps/getAllLeagueRosters is members only (#169)', () => {
    it('getAllLeagueRosters: a stranger gets 403 for a live league', async () => {
        db.league.findFirst.mockResolvedValue(leagueRow);
        const res = await call(leagueOpsController.getAllRostersByLeague, STRANGER, KEY);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.any(String) });
        expect(db.roster.findMany).not.toHaveBeenCalled();
        expect(db.user.findMany).not.toHaveBeenCalled();
    });

    it.each([
        ['the owner', OWNER, false],
        ['a member', MEMBER, false],
        ['an admin who is not a member', ADMIN, true],
    ])('getAllLeagueRosters: %s gets 200 for a live league', async (_label, email, looksUpAdmin) => {
        db.league.findFirst.mockResolvedValue(leagueRow);
        db.roster.findMany.mockResolvedValue([rosterRow(OWNER, 1)]);
        const res = await call(leagueOpsController.getAllRostersByLeague, email, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.league.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: KEY_WHERE }));
        expect(db.roster.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { leagueId: 4 } }));
        expect(db.leagueHistory.findFirst).not.toHaveBeenCalled();
        if (looksUpAdmin) expect(db.user.findUnique).toHaveBeenCalled();
        else expect(db.user.findUnique).not.toHaveBeenCalled();
    });

    it('getAllLeagueRosters: a stranger gets 403 for an archived league', async () => {
        db.league.findFirst.mockResolvedValue(null);
        db.leagueHistory.findFirst.mockResolvedValue(archived);
        const res = await call(leagueOpsController.getAllRostersByLeague, STRANGER, KEY);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(db.leagueHistory.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: KEY_WHERE }));
        expect(db.rosterHistory.findMany).not.toHaveBeenCalled();
        expect(db.roster.findMany).not.toHaveBeenCalled();
    });

    it("getAllLeagueRosters: a member reads an archived league's RosterHistory", async () => {
        db.league.findFirst.mockResolvedValue(null);
        db.leagueHistory.findFirst.mockResolvedValue(archived);
        db.rosterHistory.findMany.mockResolvedValue([historyRow(MEMBER, 2)]);
        const res = await call(leagueOpsController.getAllRostersByLeague, MEMBER, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.rosterHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { leagueName: 'Werk Room', seasonId: SEASON_ID } }));
        expect(res.json.mock.calls[0][0][0]).toMatchObject({ username: MEMBER, franchise: 'USA', season: 19 });
        expect(db.roster.findMany).not.toHaveBeenCalled();
    });

    it('getAllLeagueRosters returns 404 for an unknown league', async () => {
        db.league.findFirst.mockResolvedValue(null);
        db.leagueHistory.findFirst.mockResolvedValue(null);
        const res = await call(leagueOpsController.getAllRostersByLeague, OWNER, KEY);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(db.roster.findMany).not.toHaveBeenCalled();
        expect(db.rosterHistory.findMany).not.toHaveBeenCalled();
    });

    it('assertCanViewLeague throws NOT_A_MEMBER for a non-member non-admin and passes owner, member, admin', async () => {
        const league = { owner: OWNER, users: [OWNER, MEMBER] };
        await expect(assertCanViewLeague(STRANGER, league)).rejects.toThrow('NOT_A_MEMBER');
        await expect(assertCanViewLeague(OWNER, league)).resolves.toBeUndefined();
        await expect(assertCanViewLeague(MEMBER, league)).resolves.toBeUndefined();
        await expect(assertCanViewLeague('member@x.com', league)).resolves.toBeUndefined();
        await expect(assertCanViewLeague(ADMIN, league)).resolves.toBeUndefined();
    });
});

describe('getAllLeagueRosters returns displayName (#169)', () => {
    it('getAllLeagueRosters adds displayName to live rosters, null when unset or no account', async () => {
        db.league.findFirst.mockResolvedValue(relLeague(flatLeague([OWNER, MEMBER, GHOST])));
        db.roster.findMany.mockResolvedValue([rosterRow(OWNER, 1), rosterRow(MEMBER, 2), rosterRow(GHOST, 3)]);
        db.user.findMany.mockResolvedValue([{ email: OWNER, displayName: 'Mama' }, { email: MEMBER, displayName: null }]);
        const res = await call(leagueOpsController.getAllRostersByLeague, OWNER, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        const body = res.json.mock.calls[0][0] as Array<{ username: string; displayName: string | null }>;
        expect(body.map(r => [r.username, r.displayName])).toEqual([[OWNER, 'Mama'], [MEMBER, null], [GHOST, null]]);
        expect(db.user.findMany).toHaveBeenCalledTimes(1);
        expect(db.user.findMany).toHaveBeenCalledWith({
            where: { email: { in: [OWNER, MEMBER, GHOST] } },
            select: { email: true, displayName: true },
        });
    });

    it('getAllLeagueRosters adds displayName to archived rosters', async () => {
        db.league.findFirst.mockResolvedValue(null);
        db.leagueHistory.findFirst.mockResolvedValue(archived);
        db.rosterHistory.findMany.mockResolvedValue([historyRow(OWNER, 1), historyRow(MEMBER, 2)]);
        db.user.findMany.mockResolvedValue([{ email: MEMBER, displayName: 'Sis' }]);
        const res = await call(leagueOpsController.getAllRostersByLeague, MEMBER, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        const body = res.json.mock.calls[0][0] as Array<{ username: string; displayName: string | null }>;
        expect(body.map(r => [r.username, r.displayName])).toEqual([[OWNER, null], [MEMBER, 'Sis']]);
    });

    it('getAllLeagueRosters returns [] for a league with no rosters without a user query', async () => {
        db.league.findFirst.mockResolvedValue(relLeague(flatLeague([OWNER])));
        db.roster.findMany.mockResolvedValue([]);
        const res = await call(leagueOpsController.getAllRostersByLeague, OWNER, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith([]);
        expect(db.user.findMany).not.toHaveBeenCalled();
    });
});

describe('POST /league/getLeague is members only (#169)', () => {
    it.each([
        ['a stranger', STRANGER, 403],
        ['a member', MEMBER, 200],
        ['the owner', OWNER, 200],
        ['an admin', ADMIN, 200],
        ['anyone, for an unknown league', OWNER, 404],
    ])('getLeague: %s -> %d', async (label, email, status) => {
        db.league.findFirst.mockResolvedValue(status === 404 ? null : leagueRow);
        const res = mockRes();
        await (leagueController.getLeague as Handler)({ user: { id: 1, email }, body: KEY } as never, res);

        if (status === 200) {
            // Doc: The controller answers 200 with res.json(league) and no explicit status call.
            expect(res.status).not.toHaveBeenCalled();
            expect(res.json).toHaveBeenCalledWith(leagueBody);
        } else {
            expect(res.status).toHaveBeenCalledWith(status);
            expect(res.json).toHaveBeenCalledWith({ Error: expect.any(String) });
            expect(res.json).not.toHaveBeenCalledWith(leagueBody);
        }
        expect(label).toBeTruthy();
    });
});

describe('Leaderboard rosters carry no emails (#169)', () => {
    it('getRostersByFranchiseAndSeason returns no emails and a displayName', async () => {
        db.roster.findMany.mockResolvedValue([rosterRow(OWNER, 1), rosterRow(MEMBER, 2)]);
        db.user.findMany.mockResolvedValue([{ email: OWNER, displayName: 'Mama' }]);
        const res = await call(leagueOpsController.getRostersByFranchiseAndSeason, STRANGER, {}, { franchise: 'USA', season: '19' });

        expect(res.status).toHaveBeenCalledWith(200);
        const body = res.json.mock.calls[0][0] as Array<Record<string, unknown>>;
        expect(body).toHaveLength(2);
        for (const row of body) {
            expect(row).not.toHaveProperty('username');
            expect(row).toHaveProperty('displayName');
        }
        expect(body.map(r => r.displayName)).toEqual(['Mama', null]);
        expect(JSON.stringify(body)).not.toContain('@');
        expect(db.roster.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { league: { seasonRecord: { franchise: 'USA', season: 19 } } } }));
    });
});

describe('POST /users/getDisplayNames is removed (#169)', () => {
    it('POST /users/getDisplayNames is gone from route, controller and service', () => {
        expect((userRoutes as Router).stack.find(l => l.route?.path === '/getDisplayNames')).toBeUndefined();
        expect('getDisplayNames' in userController).toBe(false);
        expect('getDisplayNames' in userService).toBe(false);
    });

    it('SendNotification resolves recipients from user rows', async () => {
        db.user.findMany.mockResolvedValue([{ id: 1 }]);
        const out = await sendNotification.steps[0].run({ recipients: ['a@x.com', 'b@x.com'], source: 's', content: 'c' } as never);

        // Doc: Notifications link to the user by id (#117).
        expect(db.user.findMany).toHaveBeenCalledWith({ where: { email: { in: ['A@X.COM', 'B@X.COM'] } }, select: { id: true } });
        expect(out).toBe('Resolved 1 of 2 requested recipient(s).');
    });
});

describe('owner-only join request routes refuse non-owners (#169)', () => {
    const pending = joinRequestRow({ id: 3, leagueId: 4, ...KEY, requester: 'NEW@X.COM', teamName: 'Team N', queens: [], status: 'PENDING' });

    it('approveJoinRequest: a non-owner gets 403 and nothing is written', async () => {
        db.leagueJoinRequest.findUnique.mockResolvedValue(pending);
        db.league.findUnique.mockResolvedValue(leagueRow);
        const res = await call(leagueOpsController.approveJoinRequest, MEMBER, { requestId: 3 });

        expect(res.status).toHaveBeenCalledWith(403);
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.leagueJoinRequest.update).not.toHaveBeenCalled();
        expect(db.leagueJoinRequest.updateMany).not.toHaveBeenCalled();
    });

    it('denyJoinRequest: a non-owner gets 403 and nothing is written', async () => {
        db.leagueJoinRequest.findUnique.mockResolvedValue(pending);
        db.league.findUnique.mockResolvedValue(leagueRow);
        const res = await call(leagueOpsController.denyJoinRequest, MEMBER, { requestId: 3 });

        expect(res.status).toHaveBeenCalledWith(403);
        expect(db.leagueJoinRequest.update).not.toHaveBeenCalled();
        expect(db.leagueJoinRequest.updateMany).not.toHaveBeenCalled();
    });
});
