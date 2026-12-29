import { Response } from 'express';
import prisma from '../db/prisma.client';
import * as inviteController from '../controllers/invite.controller';
import { resolveJoinRequestNotifications } from '../services/notification.service';
import { FlatLeague, leagueRow, rosterRow, queenFindMany, userId, pickedNames, SEASON_ID } from './helpers/relationRows';

// Doc: #172: owners share a resettable invite link that joins without approval.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
        league: { findUnique: jest.fn() },
        leagueMember: { create: jest.fn() },
        leagueInvite: { findUnique: jest.fn(), upsert: jest.fn() },
        leagueJoinRequest: { findMany: jest.fn(), updateMany: jest.fn() },
        roster: { create: jest.fn() },
        user: { findUnique: jest.fn() },
        queen: { findMany: jest.fn() },
        activeSeasons: { findUnique: jest.fn(), findFirst: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));

type M = jest.Mock;
const db = prisma as unknown as Record<string, Record<string, M>> & { $transaction: M; $queryRaw: M };

const OWNER = 'OWNER@X.COM';
const FRIEND = 'FRIEND@X.COM';
const flatLeague: FlatLeague = {
    id: 4, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: OWNER, users: [OWNER], maxPlayers: 3,
    createdAt: new Date(), maxQueensPerTeam: 2, queenSelectionMode: 'OPEN',
};
const league = leagueRow(flatLeague);
const season = { seasonId: SEASON_ID, franchise: 'USA', season: 19, activityStatus: 'ACTIVE', endedAt: null, isUsingBrackets: false };
const PICK = { code: 'good', teamName: ' Team F ', queens: ['Shea', 'Bob'] };

const call = async (handler: (req: never, res: Response) => unknown, email: string, body: unknown, query: unknown = {}) => {
    const res = {} as Response & { status: M; json: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    await handler({ user: { id: 1, email }, body, query } as never, res);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
    db.league.findUnique.mockResolvedValue(league);
    db.leagueInvite.findUnique.mockImplementation(async ({ where }) => where.code === 'good' ? { id: 1, leagueId: 4, code: 'good' } : null);
    db.leagueInvite.upsert.mockImplementation(async ({ create }) => ({ id: 1, ...create }));
    db.leagueJoinRequest.findMany.mockResolvedValue([]);
    db.activeSeasons.findUnique.mockResolvedValue(season);
    db.activeSeasons.findFirst.mockResolvedValue(season);
    db.queen.findMany.mockImplementation(queenFindMany);
    db.roster.create.mockResolvedValue(rosterRow({ recordId: 9, leagueId: 4, leagueName: 'Werk Room', username: FRIEND, teamName: 'Team F', franchise: 'USA', season: 19, queens: ['Shea', 'Bob'], currentPoints: 0, pointUpdates: [] }));
    db.user.findUnique.mockImplementation(async ({ where }) => ({ id: userId(where.email), displayName: 'Mama Ru' }));
});

describe('managing the link', () => {
    it.each([['inviteLink', inviteController.getInviteLink], ['resetInviteLink', inviteController.resetInviteLink]])(
        'POST /league/%s returns a code to the owner, 403 to anyone else and 404 for an unknown league', async (_name, handler) => {
            const ok = await call(handler, OWNER, { leagueId: 4 });
            expect(ok.status).toBe(200);
            expect(ok.body.code).toMatch(/^[\w-]{22}$/);

            db.leagueInvite.upsert.mockClear();
            expect((await call(handler, FRIEND, { leagueId: 4 })).status).toBe(403);
            db.league.findUnique.mockResolvedValue(null);
            expect((await call(handler, OWNER, { leagueId: 4 })).status).toBe(404);
            expect((await call(handler, OWNER, {})).status).toBe(400);
            expect(db.leagueInvite.upsert).not.toHaveBeenCalled();
        });

    it('getting the link keeps an existing code; resetting replaces it', async () => {
        await call(inviteController.getInviteLink, OWNER, { leagueId: 4 });
        expect(db.leagueInvite.upsert.mock.calls[0][0].update).toEqual({});
        const { body } = await call(inviteController.resetInviteLink, OWNER, { leagueId: 4 });
        expect(db.leagueInvite.upsert.mock.calls[1][0].update.code).toBe(body.code);
    });
});

describe('GET /league/getInvitedLeague', () => {
    it('returns the league without any email', async () => {
        const { status, body } = await call(inviteController.getInvitedLeague, FRIEND, undefined, { code: 'good' });
        expect(status).toBe(200);
        expect(body).toMatchObject({ id: 4, leagueName: 'Werk Room', spotsLeft: 2, ownerDisplayName: 'Mama Ru' });
        expect(JSON.stringify(body)).not.toContain('@');
    });
});

describe('who can use an invite (lookup and join agree)', () => {
    const both = async (email: string, code = 'good') => [
        await call(inviteController.getInvitedLeague, email, undefined, { code }),
        await call(inviteController.joinByInvite, email, { ...PICK, code }),
    ];
    const expectRefused = (results: { status: number; body: { Error: string } }[], status: number, text: RegExp) => {
        for (const r of results) {
            expect(r.status).toBe(status);
            expect(r.body.Error).toMatch(text);
        }
        expect(db.roster.create).not.toHaveBeenCalled();
    };

    it('refuses an unknown or replaced code', async () => expectRefused(await both(FRIEND, 'old'), 404, /no longer valid/));
    it('refuses an existing member', async () => expectRefused(await both(OWNER), 409, /already in this league/));
    it('refuses a full league', async () => {
        db.league.findUnique.mockResolvedValue(leagueRow({ ...flatLeague, maxPlayers: 1 }));
        expectRefused(await both(FRIEND), 409, /full/);
    });
    it.each([['INACTIVE', { activityStatus: 'INACTIVE' }], ['ended', { endedAt: new Date() }]])('refuses when the season is %s', async (_n, o) => {
        db.activeSeasons.findUnique.mockResolvedValue({ ...season, ...o });
        expectRefused(await both(FRIEND), 409, /season is over/);
    });
});

describe('POST /league/joinByInvite', () => {
    it('adds the caller at once, with their team and queens', async () => {
        const { status } = await call(inviteController.joinByInvite, FRIEND, PICK);
        expect(status).toBe(201);
        expect(db.leagueMember.create).toHaveBeenCalledWith({ data: { leagueId: 4, userId: userId(FRIEND) } });
        expect(db.roster.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userId: userId(FRIEND), teamName: 'Team F' }) }));
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual(['Shea', 'Bob']);
    });

    it('approves their pending request and closes the owner notification', async () => {
        db.leagueJoinRequest.findMany.mockResolvedValue([{ id: 31 }]);
        await call(inviteController.joinByInvite, FRIEND, PICK);
        expect(db.leagueJoinRequest.updateMany).toHaveBeenCalledWith({ where: { id: { in: [31] } }, data: { status: 'APPROVED' } });
        expect(resolveJoinRequestNotifications).toHaveBeenCalledWith(31);
    });

    it('rejects a wrong queen count or a blank team name', async () => {
        const wrong = await call(inviteController.joinByInvite, FRIEND, { ...PICK, queens: ['Shea'] });
        expect(wrong).toEqual({ status: 400, body: { Error: 'Must select exactly 2 queens (selected 1)' } });
        expect((await call(inviteController.joinByInvite, FRIEND, { ...PICK, teamName: '  ' })).status).toBe(400);
        expect(db.roster.create).not.toHaveBeenCalled();
    });

    it('needs only a team name in a Manual league', async () => {
        db.league.findUnique.mockResolvedValue(leagueRow({ ...flatLeague, queenSelectionMode: 'MANUAL' }));
        expect((await call(inviteController.joinByInvite, FRIEND, { code: 'good', teamName: 'F' })).status).toBe(201);
        expect(pickedNames(db.roster.create.mock.calls[0][0].data)).toEqual([]);
    });

    it('re-checks the member list after locking the league', async () => {
        db.league.findUnique.mockResolvedValueOnce(league).mockResolvedValueOnce(leagueRow({ ...flatLeague, users: [OWNER, 'A', 'B'] }));
        expect((await call(inviteController.joinByInvite, FRIEND, PICK)).status).toBe(409);
        expect(db.roster.create).not.toHaveBeenCalled();
    });
});
