import { Response } from 'express';
import { League } from '@prisma/client';
import prisma from '../db/prisma.client';
import { removeUserFromLeague } from '../controllers/leagueOps.controller';
import { AuthRequest, RemoveUserFromLeagueBody } from '../types/api-types';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
        roster: { deleteMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const db = prisma as unknown as {
    $transaction: jest.Mock;
    league: Record<'findFirst' | 'findUnique' | 'update', jest.Mock>;
    roster: { deleteMany: jest.Mock };
};

const OWNER = 'OWNER@X.COM';
const MEMBER = 'MEMBER@X.COM';
const league: League = {
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: OWNER, users: [OWNER, MEMBER],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'OPEN',
};

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: jest.Mock; json: jest.Mock };
};

const call = async (caller: string, email: string) => {
    const req = {
        user: { id: 1, email: caller },
        body: { email, leagueName: 'Werk Room', franchise: 'USA', season: 19 },
    } as unknown as AuthRequest<RemoveUserFromLeagueBody>;
    const res = mockRes();
    await removeUserFromLeague(req, res);
    return res;
};

// Runs the interactive transaction against the same mocks, and rolls back (rejects) if any write throws.
let committed: boolean;
beforeEach(() => {
    jest.resetAllMocks();
    committed = false;
    db.league.findFirst.mockResolvedValue(league);
    db.league.findUnique.mockResolvedValue({ users: league.users });
    db.league.update.mockResolvedValue({});
    db.roster.deleteMany.mockResolvedValue({ count: 1 });
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
        const result = await fn(prisma);
        committed = true;
        return result;
    });
});

describe('POST /leagueOps/removeUserFromLeague', () => {
    it('removes the member and deletes their roster in one transaction', async () => {
        const res = await call(OWNER, MEMBER);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ email: MEMBER, deletedRosters: 1 });
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.league.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { users: [OWNER] } });
        expect(db.roster.deleteMany).toHaveBeenCalledWith({ where: { leagueName: 'Werk Room', franchise: 'USA', season: 19, username: MEMBER } });
        expect(committed).toBe(true);
    });

    it('rolls back when the roster delete fails, so the member list is not committed alone', async () => {
        db.roster.deleteMany.mockRejectedValue(new Error('db down'));
        const res = await call(OWNER, MEMBER);

        expect(res.status).toHaveBeenCalledWith(500);
        expect(db.league.update).toHaveBeenCalled();
        expect(committed).toBe(false);
    });

    it('returns 403 when the caller does not own the league', async () => {
        const res = await call('SOMEONE@X.COM', MEMBER);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('returns 400 when the owner tries to remove themselves', async () => {
        const res = await call(OWNER, OWNER);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('returns 404 when the user is not a member, and writes nothing', async () => {
        const res = await call(OWNER, 'STRANGER@X.COM');

        expect(res.status).toHaveBeenCalledWith(404);
        expect(db.league.update).not.toHaveBeenCalled();
        expect(db.roster.deleteMany).not.toHaveBeenCalled();
    });

    it('returns 404 when the league does not exist', async () => {
        db.league.findFirst.mockResolvedValue(null);
        const res = await call(OWNER, MEMBER);

        expect(res.status).toHaveBeenCalledWith(404);
    });
});
