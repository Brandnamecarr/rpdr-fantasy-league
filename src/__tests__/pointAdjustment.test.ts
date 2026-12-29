import { Response } from 'express';
import prisma from '../db/prisma.client';
import * as controller from '../controllers/pointAdjustment.controller';
import { leagueRow, rosterRow, queenRows, queenId, pickedNames } from './helpers/relationRows';

// Doc: #173: owners adjust points for queens by hand, and can undo it.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
        league: { findUnique: jest.fn() },
        leagueHistory: { findUnique: jest.fn() },
        queen: { findMany: jest.fn() },
        roster: { findMany: jest.fn(), update: jest.fn() },
        pointAdjustment: { create: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

type M = jest.Mock;
const db = prisma as unknown as Record<string, Record<string, M>> & { $transaction: M; $queryRaw: M };

const OWNER = 'OWNER@X.COM';
const MEMBER = 'MEMBER@X.COM';
const KEY = { leagueName: 'Werk Room', franchise: 'USA', season: 19 };
const league = { id: 4, ...KEY, owner: OWNER, users: [OWNER, MEMBER], maxPlayers: 8 };
const BODY = { leagueId: 4, reason: ' Cried ', queens: ['Shea', 'Bob'], points: 10 };
const flat = (recordId: number, queens: string[], currentPoints: number) => ({
    recordId, leagueId: 4, leagueName: 'Werk Room', username: `P${recordId}@X.COM`, teamName: 'T', franchise: 'USA', season: 19,
    queens, currentPoints, pointUpdates: [],
});
const rosters = [flat(1, ['Shea', 'Bob'], 100), flat(2, ['Bob', 'Naomi'], 5)];
// The cast of the season: Trixie isn't in it.
const CAST = ['Shea', 'Bob', 'Naomi'];

const call = async (handler: (req: never, res: Response) => unknown, email: string, body: unknown, query: unknown = {}) => {
    const res = {} as Response & { status: M; json: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    await handler({ user: { id: 1, email }, body, query } as never, res);
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};
const totals = () => db.roster.update.mock.calls.map(([a]) => [a.where.recordId, a.data]);

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
    db.league.findUnique.mockResolvedValue(leagueRow(league));
    db.queen.findMany.mockImplementation(async ({ where }) => queenRows(where.name.in.filter((n: string) => CAST.includes(n))));
    db.roster.findMany.mockResolvedValue(rosters.map(rosterRow));
    db.roster.update.mockImplementation(async ({ where, data }) =>
        rosterRow({ ...rosters.find(r => r.recordId === where.recordId)!, currentPoints: data.currentPoints.set }));
    db.pointAdjustment.create.mockImplementation(async ({ data }) => ({
        id: 7, leagueId: data.leagueId, reason: data.reason, points: data.points, createdAt: new Date(), undoneAt: null,
        scores: data.scores.create, queens: pickedNames(data).map(name => ({ queen: { name } })),
    }));
});

describe('POST /leagueOps/createPointAdjustment', () => {
    it('gives each team the points once per listed queen, in this league only, without touching pointUpdates', async () => {
        const { status, body } = await call(controller.createPointAdjustment, OWNER, BODY);
        expect(status).toBe(201);
        expect(totals()).toEqual([[1, { currentPoints: { set: 120 } }], [2, { currentPoints: { set: 15 } }]]);
        expect(db.roster.findMany.mock.calls[0][0].where).toEqual({ leagueId: 4, queens: { some: { queenId: { in: [queenId('Shea'), queenId('Bob')] } } } });
        expect(db.pointAdjustment.create.mock.calls[0][0].data).toMatchObject({ leagueId: 4, reason: 'Cried', points: 10 });
        // The queens are stored as rows and returned as names, in the order given (#117).
        expect(pickedNames(db.pointAdjustment.create.mock.calls[0][0].data)).toEqual(['Shea', 'Bob']);
        expect(body.adjustment.queens).toEqual(['Shea', 'Bob']);
    });

    it('stops at 0 and stores what was really applied', async () => {
        await call(controller.createPointAdjustment, OWNER, { ...BODY, points: -20 });
        expect(totals()).toEqual([[1, { currentPoints: { set: 60 } }], [2, { currentPoints: { set: 0 } }]]);
        expect(db.pointAdjustment.create.mock.calls[0][0].data.scores.create).toEqual([
            { rosterRecordId: 1, applied: -40 }, { rosterRecordId: 2, applied: -5 },
        ]);
    });

    it.each([
        ['blank reason', { reason: '  ' }], ['long reason', { reason: 'x'.repeat(201) }],
        ['no queens', { queens: [] }], ['repeated queen', { queens: ['Bob', 'Bob'] }],
        ['zero', { points: 0 }], ['a fraction', { points: 1.5 }], ['text points', { points: '5' }], ['huge points', { points: 1001 }],
        ['no league', { leagueId: undefined }], ['a queen outside the season', { queens: ['Shea', 'Trixie'] }],
    ])('returns 400 for %s', async (_n, change) => {
        expect((await call(controller.createPointAdjustment, OWNER, { ...BODY, ...change })).status).toBe(400);
        expect(db.roster.update).not.toHaveBeenCalled();
    });

    it('returns 403 for a non-owner', async () => {
        expect((await call(controller.createPointAdjustment, MEMBER, BODY)).status).toBe(403);
        expect(db.$transaction).not.toHaveBeenCalled();
    });
});

describe('POST /leagueOps/undoPointAdjustment', () => {
    beforeEach(() => {
        db.pointAdjustment.findUnique.mockResolvedValue({ id: 7, leagueId: 4 });
        db.pointAdjustment.updateMany.mockResolvedValue({ count: 1 });
        db.pointAdjustment.findUniqueOrThrow.mockResolvedValue({ id: 7, queens: [], scores: [{ rosterRecordId: 1, applied: 20 }, { rosterRecordId: 2, applied: -5 }] });
    });

    it('reverses exactly what was applied, never below 0', async () => {
        db.roster.findMany.mockResolvedValue([rosterRow({ ...rosters[0], currentPoints: 12 }), rosterRow({ ...rosters[1], currentPoints: 0 })]);
        expect((await call(controller.undoPointAdjustment, OWNER, { adjustmentId: 7 })).status).toBe(200);
        expect(totals()).toEqual([[1, { currentPoints: { set: 0 } }], [2, { currentPoints: { set: 5 } }]]);
    });

    it('returns 409 the second time and 403 for a non-owner, changing nothing', async () => {
        db.pointAdjustment.updateMany.mockResolvedValue({ count: 0 });
        expect((await call(controller.undoPointAdjustment, OWNER, { adjustmentId: 7 })).status).toBe(409);
        expect((await call(controller.undoPointAdjustment, MEMBER, { adjustmentId: 7 })).status).toBe(403);
        expect(db.roster.update).not.toHaveBeenCalled();
    });
});

describe('GET /leagueOps/getPointAdjustments', () => {
    const get = (email: string) => call(controller.getPointAdjustments, email, undefined, { leagueId: '4' });

    it('is for members only', async () => {
        db.pointAdjustment.findMany.mockResolvedValue([]);
        expect((await get(MEMBER)).status).toBe(200);
        expect((await get('STRANGER@X.COM')).status).toBe(403);
    });

    it('still works once the league is archived', async () => {
        db.league.findUnique.mockResolvedValue(null);
        db.leagueHistory.findUnique.mockResolvedValue({ owner: OWNER, users: [OWNER, MEMBER] });
        db.pointAdjustment.findMany.mockResolvedValue([{ id: 7, scores: [], queens: [{ queen: { name: 'Shea' } }] }]);
        expect(await get(MEMBER)).toEqual({ status: 200, body: [{ id: 7, scores: [], queens: ['Shea'] }] });
        expect(db.leagueHistory.findUnique.mock.calls[0][0].where).toEqual({ originalLeagueId: 4 });
    });
});
