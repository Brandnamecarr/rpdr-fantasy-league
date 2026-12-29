import { Server } from 'http';
import { AddressInfo } from 'net';
import { Request, Response } from 'express';
import { FlatLeague, leagueRow, leagueView, rosterRow, joinRequestRow, queenFindMany, userFindUnique, SEASON_ID } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import app from '../app';
import { createLeague } from '../controllers/league.controller';
import { addUserToLeague } from '../controllers/leagueOps.controller';
import { createJoinRequest, approveJoinRequest } from '../services/leagueOps.service';
import { AddUserToLeagueBody, AuthRequest, CreateLeagueInput } from '../types/api-types';

// SUBSCRIPTION-SHELVED: see #159. These tests prove the subscription feature is hidden and the
// 1-league free-tier cap is lifted. Update them when subscriptions are restored.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { findFirst: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
        leagueMember: { create: jest.fn() },
        roster: { create: jest.fn() },
        user: { findUniqueOrThrow: jest.fn(), findUnique: jest.fn() },
        leagueJoinRequest: {
            findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn(),
        },
        notification: { create: jest.fn() },
        activeSeasons: { findFirst: jest.fn(), findUnique: jest.fn() },
        bracket: { findMany: jest.fn() },
        queen: { findMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('cheerio', () => ({}));

const db = prisma as unknown as {
    $transaction: jest.Mock;
    league: Record<'findFirst' | 'findUnique' | 'findUniqueOrThrow' | 'create' | 'update' | 'count', jest.Mock>;
    leagueMember: { create: jest.Mock };
    roster: { create: jest.Mock };
    user: Record<'findUniqueOrThrow' | 'findUnique', jest.Mock>;
    leagueJoinRequest: Record<'findFirst' | 'findUnique' | 'create' | 'updateMany' | 'findUniqueOrThrow', jest.Mock>;
    notification: { create: jest.Mock };
    activeSeasons: { findFirst: jest.Mock; findUnique: jest.Mock };
    bracket: { findMany: jest.Mock };
    queen: { findMany: jest.Mock };
};

const flatLeague = (overrides: Partial<FlatLeague> = {}): FlatLeague => ({
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'OWNER@X.COM', users: ['OWNER@X.COM'],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'OPEN', ...overrides,
});
const league = (overrides: Partial<FlatLeague> = {}) => leagueRow(flatLeague(overrides));

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: jest.Mock; json: jest.Mock };
};

describe('/subscription routes are not mounted', () => {
    let server: Server;
    let base: string;

    beforeAll(async () => {
        server = app.listen(0);
        await new Promise<void>((r) => server.once('listening', () => r()));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
    });

    it.each([
        ['POST', '/subscription/start'],
        ['POST', '/subscription/cancel'],
        ['GET', '/subscription/status'],
        ['POST', '/subscription/webhook'],
    ])('%s %s returns 404', async (method, path) => {
        const res = await fetch(base + path, {
            method,
            headers: { 'Content-Type': 'application/json', Connection: 'close' },
            body: method === 'POST' ? '{}' : undefined,
        });
        expect(res.status).toBe(404);
    });
});

describe('the 1-league free-tier cap is lifted', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        // State that used to trigger FREE_TIER_LEAGUE_LIMIT: a free user already in one league.
        db.user.findUniqueOrThrow.mockResolvedValue({ membership: null });
        db.league.count.mockResolvedValue(1);
        db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
        db.league.create.mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data }));
        db.league.findUniqueOrThrow.mockResolvedValue(league());
        db.roster.create.mockResolvedValue(rosterRow({ recordId: 9, leagueName: 'Werk Room', username: 'BUSY@X.COM', teamName: 'Team', franchise: 'USA', season: 19, queens: ['Shea'], currentPoints: 0, pointUpdates: [] }));
        db.notification.create.mockImplementation(({ data }) => Promise.resolve({ notifId: 1, ...data, recipient: { email: 'X' } }));
        db.league.update.mockResolvedValue({});
        db.user.findUnique.mockImplementation(userFindUnique);
        db.activeSeasons.findFirst.mockResolvedValue({ seasonId: SEASON_ID, isUsingBrackets: false });
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.queen.findMany.mockImplementation(queenFindMany);
    });

    const expectNoCap = (res: { status: jest.Mock; json: jest.Mock }) => {
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.status).not.toHaveBeenCalledWith(403);
        expect(res.json).not.toHaveBeenCalledWith({ Error: 'FREE_TIER_LEAGUE_LIMIT' });
        expect(db.league.count).not.toHaveBeenCalled();
    };

    it('createLeague responds 201 for a user already in a league', async () => {
        const req = {
            user: { id: 1, email: 'BUSY@X.COM' },
            body: {
                leagueName: 'Second League', users: [], maxPlayers: 8, maxQueensPerTeam: 1,
                teamName: 'Team', franchise: 'USA', season: 19, queens: ['Shea'],
            },
        } as unknown as AuthRequest<CreateLeagueInput>;
        const res = mockRes();

        await createLeague(req, res);

        expectNoCap(res);
    });

    it('addUserToLeague responds 201 for a user already in a league', async () => {
        db.league.findFirst.mockResolvedValue(league());
        db.league.findFirst.mockResolvedValue(league({ maxQueensPerTeam: 1 }));
        const req = {
            user: { id: 2, email: 'BUSY@X.COM' },
            body: { teamName: 'Team', leagueName: 'Werk Room', queens: ['Shea'], franchise: 'USA', season: 19 },
        } as unknown as AuthRequest<AddUserToLeagueBody>;
        const res = mockRes();

        await addUserToLeague(req, res);

        expectNoCap(res);
    });

    it('createJoinRequest resolves for a user already in a league', async () => {
        db.leagueJoinRequest.findFirst.mockResolvedValue(null);
        db.leagueJoinRequest.create.mockResolvedValue(joinRequestRow({ id: 5, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: 'BUSY@X.COM', teamName: 'Team', queens: [], status: 'PENDING' }));

        await expect(createJoinRequest('busy@x.com', 'Team', [], leagueView(flatLeague()), 'USA', 19))
            .resolves.toMatchObject({ id: 5, requester: 'BUSY@X.COM' });
        expect(db.league.count).not.toHaveBeenCalled();
    });

    it('approveJoinRequest resolves for a requester already in a league', async () => {
        const pending = {
            id: 7, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: 'BUSY@X.COM',
            teamName: 'Team', queens: ['Shea'], status: 'PENDING',
        };
        db.leagueJoinRequest.findUnique.mockResolvedValue(joinRequestRow(pending));
        db.league.findUnique.mockResolvedValue(league({ maxQueensPerTeam: 1 }));
        db.leagueJoinRequest.updateMany.mockResolvedValue({ count: 1 });
        db.leagueJoinRequest.findUniqueOrThrow.mockResolvedValue(joinRequestRow({ ...pending, status: 'APPROVED' }));

        const result = await approveJoinRequest(7, 'owner@x.com');

        expect(result.request.status).toBe('APPROVED');
        expect(result.roster).toBeTruthy();
        expect(db.league.count).not.toHaveBeenCalled();
    });
});
