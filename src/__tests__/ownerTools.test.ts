import { Request, Response } from 'express';
import prisma from '../db/prisma.client';
import * as leagueOpsController from '../controllers/leagueOps.controller';
import { listWorkflows } from '../controllers/admin.controller';
import { WORKFLOWS } from '../workflows/workflow.definitions';
import { leagueRow } from './helpers/relationRows';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), update: jest.fn(), delete: jest.fn() },
        roster: { count: jest.fn() },
        leagueJoinRequest: { count: jest.fn() },
        leagueInvite: { deleteMany: jest.fn() },
        pointAdjustment: { deleteMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn() },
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
    league: Record<'findFirst' | 'update' | 'delete', M>;
    roster: { count: M };
    leagueJoinRequest: { count: M };
    activeSeasons: { findUnique: M };
};

const OWNER = 'OWNER@X.COM';
const MEMBER = 'MEMBER@X.COM';
const KEY = { leagueName: 'Werk Room', franchise: 'USA', season: 19 };
const flatLeague = {
    id: 4, ...KEY, owner: OWNER, users: [OWNER, MEMBER], maxPlayers: 5, createdAt: new Date(),
    maxQueensPerTeam: 3, queenSelectionMode: 'OPEN' as const,
};
const league = leagueRow(flatLeague);

const mockRes = () => {
    const res = {} as Response;
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const call = async (handler: (req: never, res: Response) => unknown, caller: string, body: Record<string, unknown>) => {
    const res = mockRes();
    await handler({ user: { id: 1, email: caller }, body } as never, res);
    return res;
};

beforeEach(() => {
    jest.clearAllMocks();
    db.league.findFirst.mockResolvedValue(league);
    db.league.update.mockImplementation(async ({ data }: { data: { maxPlayers: number } }) => ({ ...league, ...data }));
});

describe('POST /leagueOps/increaseLeagueSize sets any size from the member count up (#158)', () => {
    it.each([
        ['lowers to the member count', 2],
        ['keeps the current max', 5],
        ['raises it', 8],
    ])('%s', async (_label, newMaxPlayers) => {
        const res = await call(leagueOpsController.increaseLeagueSize, OWNER, { ...KEY, newMaxPlayers });

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.league.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 4 }, data: { maxPlayers: newMaxPlayers } }));
    });

    it('returns 400 naming the member count when the size is below it, and changes nothing', async () => {
        const res = await call(leagueOpsController.increaseLeagueSize, OWNER, { ...KEY, newMaxPlayers: 1 });

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.stringContaining('2 members') });
        expect(db.league.update).not.toHaveBeenCalled();
    });

    it.each([0, 2.5, 'abc'])('returns 400 for a size of %p', async (newMaxPlayers) => {
        const res = await call(leagueOpsController.increaseLeagueSize, OWNER, { ...KEY, newMaxPlayers });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.update).not.toHaveBeenCalled();
    });

    it('still rejects a non-owner', async () => {
        const res = await call(leagueOpsController.increaseLeagueSize, MEMBER, { ...KEY, newMaxPlayers: 8 });
        expect(res.status).toHaveBeenCalledWith(403);
        expect(db.league.update).not.toHaveBeenCalled();
    });
});

describe('POST /leagueOps/deleteLeague (#163)', () => {
    const seasonIs = (activityStatus: string | null) =>
        db.activeSeasons.findUnique.mockResolvedValue(activityStatus ? { franchise: 'USA', season: 19, activityStatus } : null);
    const expectNothingDeleted = () => {
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.league.delete).not.toHaveBeenCalled();
    };

    beforeEach(() => {
        db.$transaction.mockImplementation(async (ops: unknown[]) => Promise.all(ops));
        db.roster.count.mockResolvedValue(2);
        db.leagueJoinRequest.count.mockResolvedValue(1);
        db.league.delete.mockResolvedValue(league);
    });

    it.each(['ACTIVE', 'UPCOMING'])('lets the owner delete in an %s season, with rosters and join requests in one transaction', async (status) => {
        seasonIs(status);
        const res = await call(leagueOpsController.deleteLeague, OWNER, KEY);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ deletedRosters: 2, deletedJoinRequests: 1 });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        // Rosters, members, join requests and the invite go with the league by cascade (#117).
        expect(db.roster.count).toHaveBeenCalledWith({ where: { leagueId: 4 } });
        expect(db.leagueJoinRequest.count).toHaveBeenCalledWith({ where: { leagueId: 4 } });
        expect(db.league.delete).toHaveBeenCalledWith({ where: { id: 4 } });
    });

    it('returns 403 for a caller who is not the owner', async () => {
        seasonIs('ACTIVE');
        const res = await call(leagueOpsController.deleteLeague, MEMBER, KEY);
        expect(res.status).toHaveBeenCalledWith(403);
        expectNothingDeleted();
    });

    it('returns 404 for an unknown league', async () => {
        db.league.findFirst.mockResolvedValue(null);
        const res = await call(leagueOpsController.deleteLeague, OWNER, KEY);
        expect(res.status).toHaveBeenCalledWith(404);
        expectNothingDeleted();
    });

    it.each(['INACTIVE', null])('returns 409 when the season is %p', async (status) => {
        seasonIs(status);
        const res = await call(leagueOpsController.deleteLeague, OWNER, KEY);
        expect(res.status).toHaveBeenCalledWith(409);
        expectNothingDeleted();
    });

    it('returns 400 without franchise and season', async () => {
        const res = await call(leagueOpsController.deleteLeague, OWNER, { leagueName: 'Werk Room' });
        expect(res.status).toHaveBeenCalledWith(400);
        expectNothingDeleted();
    });
});

describe('GET /admin/workflows (#127)', () => {
    it('returns every registered workflow with its step names and input fields', () => {
        const res = mockRes();
        listWorkflows({} as Request, res);

        const body = (res.json as M).mock.calls[0][0] as Array<{ id: string; stepNames: string[]; requiresInput: boolean; inputFields: string[] }>;
        expect(res.status).toHaveBeenCalledWith(200);
        expect(body.map(w => w.id)).toEqual(WORKFLOWS.map(w => w.id));
        expect(body.find(w => w.id === 'look-finder')).toEqual({
            id: 'look-finder', name: 'LookFinder',
            stepNames: ['LookFinder-L1-Scrape', 'LookFinder-L2-Validate', 'LookFinder-L3-OpenSurvey'],
            requiresInput: true, inputFields: ['franchise', 'season', 'episode', 'bracketName'],
        });
        expect(body.find(w => w.id === 'database-backup')).toMatchObject({ requiresInput: false, inputFields: [] });
        expect(body.filter(w => w.requiresInput).map(w => w.id).sort())
            .toEqual(['database-restore', 'look-finder', 'send-email', 'send-notification']);
    });
});
