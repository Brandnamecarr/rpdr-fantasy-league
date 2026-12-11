import { Response } from 'express';
import jwt from 'jsonwebtoken';
import { League } from '@prisma/client';
import prisma from '../db/prisma.client';
import { normalizeEmail, normalizeEmails, normalizeNotificationSource } from '../util/email/normalizeEmail';
import { protect } from '../util/credentials/TokenManager';
import { createLeague } from '../services/league.service';
import { addUserToLeague, createJoinRequest } from '../services/leagueOps.service';
import { makeNewNotification } from '../services/notification.service';
import { AuthRequest } from '../types/api-types';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        league: { create: jest.fn(), update: jest.fn(), count: jest.fn() },
        roster: { create: jest.fn() },
        user: { findUniqueOrThrow: jest.fn() },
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
    league: Record<'create' | 'update' | 'count', jest.Mock>;
    roster: { create: jest.Mock };
    user: { findUniqueOrThrow: jest.Mock };
    leagueJoinRequest: Record<'findFirst' | 'create', jest.Mock>;
    notification: { create: jest.Mock };
};

const league = (overrides: Partial<League> = {}): League => ({
    id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'OWNER@X.COM', users: ['OWNER@X.COM'],
    maxPlayers: 8, createdAt: new Date(), maxQueensPerTeam: 3, queenSelectionMode: 'OPEN', ...overrides,
});

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
    db.league.create.mockImplementation(({ data }) => Promise.resolve(data));
    db.roster.create.mockImplementation(({ data }) => Promise.resolve(data));
    db.notification.create.mockImplementation(({ data }) => Promise.resolve(data));
    db.leagueJoinRequest.create.mockImplementation(({ data }) => Promise.resolve({ id: 5, ...data }));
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
    it('normalizes the email from the JWT before controllers see it', () => {
        const token = jwt.sign({ id: 1, email: 'mixed@Case.com' }, 'testing');
        const req = { headers: { authorization: `Bearer ${token}` } } as unknown as AuthRequest;
        const next = jest.fn();
        protect(req, {} as Response, next);

        expect(next).toHaveBeenCalled();
        expect(req.user?.email).toBe('MIXED@CASE.COM');
    });
});

describe('services store emails uppercase', () => {
    it('createLeague stores owner, users and the owner roster uppercase, without case duplicates', async () => {
        await createLeague('Werk Room', 'owner@x.com', ['owner@x.com', 'OWNER@X.COM', 'pal@x.com'], 8, 3, 'USA', 19, 'Team', []);

        const { data: leagueData } = db.league.create.mock.calls[0][0];
        expect(leagueData.owner).toBe('OWNER@X.COM');
        expect(leagueData.users).toEqual(['OWNER@X.COM', 'PAL@X.COM']);
        expect(db.roster.create.mock.calls[0][0].data.username).toBe('OWNER@X.COM');
    });

    it('addUserToLeague treats a different-case email as the same member', async () => {
        const result = await addUserToLeague('owner@x.com', 'Team', league(), [], 'USA', 19);

        expect(result).toBeNull();
        expect(db.league.update).not.toHaveBeenCalled();
        expect(db.roster.create).not.toHaveBeenCalled();
    });

    it('addUserToLeague stores a new member uppercase', async () => {
        await addUserToLeague('new@x.com', 'Team', league(), [], 'USA', 19);

        expect(db.league.update.mock.calls[0][0].data.users.push).toBe('NEW@X.COM');
        expect(db.roster.create.mock.calls[0][0].data.username).toBe('NEW@X.COM');
    });

    it('createJoinRequest stores the requester uppercase', async () => {
        // SUBSCRIPTION-SHELVED: see #159
        // db.user.findUniqueOrThrow.mockResolvedValue({ membership: null });
        // db.league.count.mockResolvedValue(0);
        db.leagueJoinRequest.findFirst.mockResolvedValue(null);

        await createJoinRequest('asker@x.com', 'Team', [], league(), 'USA', 19);

        // SUBSCRIPTION-SHELVED: see #159
        // expect(db.user.findUniqueOrThrow.mock.calls[0][0].where.email).toBe('ASKER@X.COM');
        expect(db.leagueJoinRequest.create.mock.calls[0][0].data.requester).toBe('ASKER@X.COM');
    });

    it('makeNewNotification stores the destination uppercase', async () => {
        await makeNewNotification('SERVER', 'someone@x.com', 'hi');

        const { data } = db.notification.create.mock.calls[0][0];
        expect(data.destination).toBe('SOMEONE@X.COM');
        expect(data.source).toBe('SERVER');
    });
});
