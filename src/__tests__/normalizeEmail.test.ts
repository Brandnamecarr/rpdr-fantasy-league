import { Response } from 'express';
import jwt from 'jsonwebtoken';
import { FlatLeague, leagueRow, leagueView, rosterRow, joinRequestRow, userFindUnique, userId, SEASON_ID } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import { normalizeEmail, normalizeEmails, normalizeNotificationSource } from '../util/email/normalizeEmail';
import { createLeague } from '../services/league.service';
import { addUserToLeague, createJoinRequest } from '../services/leagueOps.service';
import { makeNewNotification } from '../services/notification.service';
import { AuthRequest } from '../types/api-types';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { create: jest.fn(), update: jest.fn(), count: jest.fn(), findUniqueOrThrow: jest.fn() },
        leagueMember: { create: jest.fn() },
        activeSeasons: { findUnique: jest.fn() },
        roster: { create: jest.fn() },
        user: { findUniqueOrThrow: jest.fn(), findUnique: jest.fn() },
        leagueJoinRequest: { findFirst: jest.fn(), create: jest.fn() },
        notification: { create: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const db = prisma as unknown as {
    $transaction: jest.Mock;
    league: Record<'create' | 'update' | 'count' | 'findUniqueOrThrow', jest.Mock>;
    leagueMember: { create: jest.Mock };
    activeSeasons: { findUnique: jest.Mock };
    roster: { create: jest.Mock };
    user: Record<'findUniqueOrThrow' | 'findUnique', jest.Mock>;
    leagueJoinRequest: Record<'findFirst' | 'create', jest.Mock>;
    notification: { create: jest.Mock };
};

const flatLeague = (overrides: Partial<FlatLeague> = {}): FlatLeague => ({
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'OWNER@X.COM', users: ['OWNER@X.COM'],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'OPEN', ...overrides,
});
const league = (overrides: Partial<FlatLeague> = {}) => leagueView(flatLeague(overrides));
const roster = rosterRow({ recordId: 9, leagueName: 'Werk Room', username: 'X@X.COM', teamName: 'Team', franchise: 'USA', season: 19, queens: [], currentPoints: 0, pointUpdates: [] });

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
    db.league.create.mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data }));
    db.league.findUniqueOrThrow.mockResolvedValue(leagueRow(flatLeague()));
    db.roster.create.mockResolvedValue(roster);
    db.user.findUnique.mockImplementation(userFindUnique);
    db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
    db.notification.create.mockImplementation(({ data }) => Promise.resolve({ notifId: 1, ...data, recipient: { email: 'X' } }));
    db.leagueJoinRequest.create.mockResolvedValue(joinRequestRow({ id: 5, leagueName: 'Werk Room', franchise: 'USA', season: 19, requester: 'ASKER@X.COM', teamName: 'Team', queens: [], status: 'PENDING' }));
});

describe('normalizeEmail helpers', () => {
    it('trims and uppercases an email', () => {
        expect(normalizeEmail('  Mama.Ru@Example.com ')).toBe('MAMA.RU@EXAMPLE.COM');
    });

    it('drops emails that differ only by case or whitespace, keeping first-seen order', () => {
        expect(normalizeEmails(['b@x.com', 'a@x.com', ' B@X.COM'])).toEqual(['B@X.COM', 'A@X.COM']);
    });

    it('normalizes an email notification source but leaves sender labels alone', () => {
        expect(normalizeNotificationSource('admin@x.com')).toBe('ADMIN@X.COM');
        expect(normalizeNotificationSource('SERVER')).toBe('SERVER');
        expect(normalizeNotificationSource('RuPaul')).toBe('RuPaul');
    });
});

describe('protect', () => {
    // Doc: The test's own JWT secret. TokenManager reads JWT_SECRET once at load, so it is loaded
    // Doc: below with this value, whatever .env or CI sets (#181).
    const TEST_JWT_SECRET = 'normalize-email-test-secret';
    let protect: typeof import('../util/credentials/TokenManager').protect;

    beforeAll(() => {
        const saved = process.env.JWT_SECRET;
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        try {
            jest.isolateModules(() => {
                protect = require('../util/credentials/TokenManager').protect;
            });
        } finally {
            if (saved === undefined) delete process.env.JWT_SECRET;
            else process.env.JWT_SECRET = saved;
        }
    });

    it('normalizes the email from the JWT before controllers see it', async () => {
        const token = jwt.sign({ id: 1, email: 'mixed@Case.com' }, TEST_JWT_SECRET);
        const req = { headers: { authorization: `Bearer ${token}` } } as unknown as AuthRequest;
        const res = {} as Response & { status: jest.Mock; json: jest.Mock };
        res.status = jest.fn().mockReturnValue(res);
        res.json = jest.fn().mockReturnValue(res);
        const next = jest.fn();

        await protect(req, res, next);

        expect(res.status).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalled();
        expect(req.user?.email).toBe('MIXED@CASE.COM');
    });
});

describe('services store emails uppercase', () => {
    it('createLeague stores owner, users and the owner roster uppercase, without case duplicates', async () => {
        await createLeague('Werk Room', 'owner@x.com', ['owner@x.com', 'OWNER@X.COM', 'pal@x.com'], 8, 3, 'USA', 19, 'Team', []);

        // Emails are looked up uppercase, and each member is linked once (#117).
        const { data: leagueData } = db.league.create.mock.calls[0][0];
        expect(leagueData.ownerId).toBe(userId('OWNER@X.COM'));
        expect(leagueData.members.create.map((m: { userId: number }) => m.userId)).toEqual([userId('OWNER@X.COM'), userId('PAL@X.COM')]);
        expect(db.user.findUnique.mock.calls.map(c => c[0].where.email)).toEqual(['OWNER@X.COM', 'PAL@X.COM']);
        expect(db.roster.create.mock.calls[0][0].data.userId).toBe(userId('OWNER@X.COM'));
    });

    it('addUserToLeague treats a different-case email as the same member', async () => {
        const result = await addUserToLeague('owner@x.com', 'Team', league(), [], 'USA', 19);

        expect(result).toBeNull();
        expect(db.leagueMember.create).not.toHaveBeenCalled();
        expect(db.roster.create).not.toHaveBeenCalled();
    });

    it('addUserToLeague stores a new member uppercase', async () => {
        await addUserToLeague('new@x.com', 'Team', league(), [], 'USA', 19);

        expect(db.user.findUnique.mock.calls[0][0].where.email).toBe('NEW@X.COM');
        expect(db.leagueMember.create.mock.calls[0][0].data.userId).toBe(userId('NEW@X.COM'));
        expect(db.roster.create.mock.calls[0][0].data.userId).toBe(userId('NEW@X.COM'));
    });

    it('createJoinRequest stores the requester uppercase', async () => {
        // SUBSCRIPTION-SHELVED: see #159
        // db.user.findUniqueOrThrow.mockResolvedValue({ membership: null });
        // db.league.count.mockResolvedValue(0);
        db.leagueJoinRequest.findFirst.mockResolvedValue(null);

        await createJoinRequest('asker@x.com', 'Team', [], league(), 'USA', 19);

        // SUBSCRIPTION-SHELVED: see #159
        // expect(db.user.findUniqueOrThrow.mock.calls[0][0].where.email).toBe('ASKER@X.COM');
        expect(db.leagueJoinRequest.findFirst.mock.calls[0][0].where.requesterUser).toEqual({ email: 'ASKER@X.COM' });
        expect(db.leagueJoinRequest.create.mock.calls[0][0].data.requesterId).toBe(userId('ASKER@X.COM'));
    });

    it('makeNewNotification stores the destination uppercase', async () => {
        await makeNewNotification('SERVER', 'someone@x.com', 'hi');

        const { data } = db.notification.create.mock.calls[0][0];
        expect(db.user.findUnique.mock.calls[0][0].where.email).toBe('SOMEONE@X.COM');
        expect(data.recipientId).toBe(userId('SOMEONE@X.COM'));
        expect(data.source).toBe('SERVER');
    });
});
