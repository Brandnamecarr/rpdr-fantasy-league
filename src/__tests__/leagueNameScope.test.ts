import { Request, Response } from 'express';
import prisma from '../db/prisma.client';
import * as leagueOpsController from '../controllers/leagueOps.controller';
import * as leagueController from '../controllers/league.controller';
import { deleteLeague as adminDeleteLeague } from '../controllers/admin.controller';
import * as leagueOpsService from '../services/leagueOps.service';
import * as leagueService from '../services/league.service';
import { readLeagueKey } from '../util/league/leagueKey';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), delete: jest.fn() },
        roster: { findMany: jest.fn(), deleteMany: jest.fn() },
        rosterHistory: { findMany: jest.fn() },
        leagueHistory: { findFirst: jest.fn() },
        user: { findMany: jest.fn(), findUnique: jest.fn() },
        leagueJoinRequest: { deleteMany: jest.fn() },
        leagueInvite: { deleteMany: jest.fn() },
        pointAdjustment: { deleteMany: jest.fn() },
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
    league: Record<'findFirst' | 'delete', M>;
    roster: Record<'findMany' | 'deleteMany', M>;
    rosterHistory: { findMany: M };
    leagueHistory: { findFirst: M };
    user: Record<'findMany' | 'findUnique', M>;
    leagueJoinRequest: { deleteMany: M };
};

const OWNER = 'OWNER@X.COM';
const KEY = { leagueName: 'Werk Room', franchise: 'USA', season: 19 };
const league = {
    id: 4, ...KEY, owner: OWNER, users: [OWNER], maxPlayers: 8, createdAt: new Date(),
    maxQueensPerTeam: 3, queenSelectionMode: 'MANUAL',
};
const uniqueViolation = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

const mockRes = () => {
    const res = {} as Response;
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const asReq = (body: Record<string, unknown>) => ({ user: { id: 1, email: OWNER }, body }) as unknown as Request & never;

beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
});

describe('readLeagueKey (#116)', () => {
    it('accepts a numeric-string season', () => {
        expect(readLeagueKey({ ...KEY, season: '19' })).toEqual(KEY);
    });
    it.each([
        ['no franchise', { leagueName: 'Werk Room', season: 19 }],
        ['no season', { leagueName: 'Werk Room', franchise: 'USA' }],
        ['a blank name', { ...KEY, leagueName: ' ' }],
        ['a non-numeric season', { ...KEY, season: 'nineteen' }],
    ])('returns null with %s', (_label, body) => {
        expect(readLeagueKey(body)).toBeNull();
    });
});

describe('routes that find a league by name require franchise and season (#116)', () => {
    it.each([
        ['getAllLeagueRosters', leagueOpsController.getAllRostersByLeague],
        ['getLeague', leagueController.getLeague],
        ['addUserToLeague', leagueOpsController.addUserToLeague],
        ['requestToJoinLeague', leagueOpsController.requestToJoinLeague],
        ['admin deleteLeague', adminDeleteLeague],
    ])('%s returns 400 with only leagueName', async (_label, handler) => {
        const res = mockRes();
        await (handler as (req: unknown, res: Response) => Promise<unknown>)(asReq({ leagueName: 'Werk Room' }), res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.league.findFirst).not.toHaveBeenCalled();
    });

    it("getAllLeagueRosters reads an archived league's RosterHistory by the full key", async () => {
        db.league.findFirst.mockResolvedValue(null);
        db.leagueHistory.findFirst.mockResolvedValue({ owner: OWNER, users: [OWNER] });
        db.rosterHistory.findMany.mockResolvedValue([{ recordId: 1, username: OWNER }]);
        db.user.findMany.mockResolvedValue([]);
        const res = mockRes();

        await leagueOpsController.getAllRostersByLeague(asReq(KEY), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.league.findFirst).toHaveBeenCalledWith({ where: KEY, select: { owner: true, users: true } });
        expect(db.leagueHistory.findFirst).toHaveBeenCalledWith({ where: KEY, select: { owner: true, users: true } });
        expect(db.rosterHistory.findMany).toHaveBeenCalledWith({ where: KEY });
        expect(db.roster.findMany).not.toHaveBeenCalled();
    });

    it('getAllLeagueRosters reads a live league\'s rosters by the full key', async () => {
        db.league.findFirst.mockResolvedValue({ owner: OWNER, users: [OWNER] });
        db.roster.findMany.mockResolvedValue([{ recordId: 1, username: OWNER }]);
        db.user.findMany.mockResolvedValue([]);
        const res = mockRes();

        await leagueOpsController.getAllRostersByLeague(asReq(KEY), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.roster.findMany).toHaveBeenCalledWith({ where: KEY });
        expect(db.leagueHistory.findFirst).not.toHaveBeenCalled();
        expect(db.rosterHistory.findMany).not.toHaveBeenCalled();
    });

    it('admin deleteLeague deletes only that season\'s league and rosters', async () => {
        db.league.findFirst.mockResolvedValue(league);
        db.$transaction.mockImplementation(async (ops: unknown[]) => Promise.all(ops));
        db.roster.deleteMany.mockResolvedValue({ count: 2 });
        db.leagueJoinRequest.deleteMany.mockResolvedValue({ count: 1 });
        db.league.delete.mockResolvedValue(league);
        const res = mockRes();

        await adminDeleteLeague(asReq(KEY), res);

        expect(db.league.findFirst).toHaveBeenCalledWith({ where: KEY });
        expect(db.roster.deleteMany).toHaveBeenCalledWith({ where: KEY });
        expect(db.leagueJoinRequest.deleteMany).toHaveBeenCalledWith({ where: KEY });
        expect(db.league.delete).toHaveBeenCalledWith({ where: { id: 4 } });
        expect(res.status).toHaveBeenCalledWith(200);
    });
});

describe('unique violations map to 409 (#116, #118)', () => {
    it('createLeague returns 409 when the name is taken in that franchise and season', async () => {
        jest.spyOn(leagueService, 'createLeague').mockRejectedValue(uniqueViolation());
        const res = mockRes();

        await leagueController.createLeague(asReq({
            ...KEY, maxPlayers: 8, maxQueensPerTeam: 3, teamName: 'Team A', queenSelectionMode: 'MANUAL',
        }), res);

        expect(res.status).toHaveBeenCalledWith(409);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.stringContaining('already exists for this season') });
    });

    it('addUserToLeague returns 409 when the caller already has a roster in the league', async () => {
        db.league.findFirst.mockResolvedValue(league);
        jest.spyOn(leagueOpsService, 'addUserToLeague').mockRejectedValue(uniqueViolation());
        const res = mockRes();

        await leagueOpsController.addUserToLeague(asReq({ ...KEY, teamName: 'Team A' }), res);

        expect(res.status).toHaveBeenCalledWith(409);
    });

    it('approveJoinRequest returns 409 when the requester already has a roster in the league', async () => {
        jest.spyOn(leagueOpsService, 'approveJoinRequest').mockRejectedValue(uniqueViolation());
        const res = mockRes();

        await leagueOpsController.approveJoinRequest(asReq({ requestId: 3 }), res);

        expect(res.status).toHaveBeenCalledWith(409);
    });
});
