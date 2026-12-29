import { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.client';
import { searchAvailableLeagues } from '../services/league.service';
import * as leagueService from '../services/league.service';
import { getAvailableLeagues } from '../controllers/league.controller';
import { AuthRequest } from '../types/api-types';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: { $queryRaw: jest.fn(), $transaction: jest.fn() },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockQueryRaw = prisma.$queryRaw as unknown as jest.Mock;
const mockTransaction = prisma.$transaction as unknown as jest.Mock;

const row = (leagueName: string, playerCount: number, maxPlayers = 8) => ({
    id: 1, leagueName, franchise: 'USA', season: 19, maxPlayers, maxQueensPerTeam: 3, playerCount, ownerDisplayName: 'Mama Ru',
});

// $queryRaw is called as a tagged template: (strings, ...values). Rebuild the Prisma.Sql it describes.
const sqlOfCall = (n: number): Prisma.Sql => {
    const [strings, ...values] = mockQueryRaw.mock.calls[n];
    return Prisma.sql(strings, ...values);
};

describe('searchAvailableLeagues', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockQueryRaw.mockImplementation(() => 'query');
    });

    it('returns the page with spots left, the total, and no emails', async () => {
        mockTransaction.mockResolvedValue([[row('Drag Race Fans', 3)], [{ total: 41 }]]);

        const result = await searchAvailableLeagues({ email: 'me@x.com', page: 3, pageSize: 20 });

        expect(result).toEqual({
            leagues: [{ ...row('Drag Race Fans', 3), spotsLeft: 5 }],
            total: 41,
            page: 3,
            pageSize: 20,
        });
        expect(JSON.stringify(result)).not.toMatch(/@/);
    });

    it('filters out full leagues and the caller\'s own leagues in SQL, with the caller uppercased', async () => {
        mockTransaction.mockResolvedValue([[], [{ total: 0 }]]);

        await searchAvailableLeagues({ email: 'me@x.com', page: 1, pageSize: 20 });

        const { sql, values } = sqlOfCall(0);
        // Members are LeagueMember rows and the owner is a User row (#117).
        expect(sql).toContain('(SELECT COUNT(*) FROM "LeagueMember" m WHERE m."leagueId" = l."id") < l."maxPlayers"');
        expect(sql).toContain('UPPER(o."email") <>');
        expect(sql).toContain('JOIN "User" mu ON mu."id" = m."userId"');
        expect(sql).toContain('JOIN "ActiveSeasons" s ON s."seasonId" = l."seasonId"');
        expect(sql).not.toContain('ILIKE');
        expect(sql).toContain('l."queenSelectionMode"::text AS "queenSelectionMode"');
        expect(values).toContain('ME@X.COM');
        expect(values).not.toContain('me@x.com');
    });

    it('adds the name, franchise and season filters and pages with LIMIT/OFFSET', async () => {
        mockTransaction.mockResolvedValue([[], [{ total: 0 }]]);

        await searchAvailableLeagues({ email: 'me@x.com', q: 'drag', franchise: 'USA', season: 19, page: 3, pageSize: 10 });

        const { sql, values } = sqlOfCall(0);
        expect(sql).toContain('l."leagueName" ILIKE');
        expect(sql).toContain('s."franchise" =');
        expect(sql).toContain('s."season" =');
        expect(values).toEqual(expect.arrayContaining(['%drag%', 'USA', 19, 10, 20]));
        // The count query uses the same filters
        expect(sqlOfCall(1).values).toEqual(expect.arrayContaining(['%drag%', 'USA', 19]));
    });

    it('treats % and _ in the search text literally', async () => {
        mockTransaction.mockResolvedValue([[], [{ total: 0 }]]);

        await searchAvailableLeagues({ email: 'me@x.com', q: '100%_fun', page: 1, pageSize: 20 });

        expect(sqlOfCall(0).values).toContain('%100\\%\\_fun%');
    });
});

const mockRes = () => {
    const res = {} as Response & { status: jest.Mock; json: jest.Mock };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};
const request = (query: Record<string, unknown>) =>
    ({ query, user: { id: 1, email: 'ME@X.COM' } } as unknown as AuthRequest);

describe('getAvailableLeagues controller', () => {
    let search: jest.SpyInstance;

    beforeEach(() => {
        jest.restoreAllMocks();
        search = jest.spyOn(leagueService, 'searchAvailableLeagues')
            .mockResolvedValue({ leagues: [], total: 0, page: 1, pageSize: 20 });
    });

    it('defaults to page 1 of 20 and takes the caller from the JWT', async () => {
        const res = mockRes();
        await getAvailableLeagues(request({ email: 'someone@else.com' }), res);

        expect(search).toHaveBeenCalledWith({ email: 'ME@X.COM', q: undefined, franchise: undefined, season: undefined, page: 1, pageSize: 20 });
        expect(res.status).toHaveBeenCalledWith(200);
    });

    it('passes trimmed filters through', async () => {
        const res = mockRes();
        await getAvailableLeagues(request({ q: '  drag ', franchise: 'USA', season: '19', page: '2', pageSize: '50' }), res);

        expect(search).toHaveBeenCalledWith({ email: 'ME@X.COM', q: 'drag', franchise: 'USA', season: 19, page: 2, pageSize: 50 });
    });

    it.each([
        ['page=0', { page: '0' }],
        ['a non-numeric season', { season: 'nineteen' }],
        ['pageSize over 50', { pageSize: '51' }],
        ['a negative pageSize', { pageSize: '-5' }],
        ['a repeated q', { q: ['a', 'b'] }],
    ])('rejects %s with a 400', async (_label, query) => {
        const res = mockRes();
        await getAvailableLeagues(request(query), res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ Error: expect.any(String) });
        expect(search).not.toHaveBeenCalled();
    });

    it('returns a 500 when the search fails', async () => {
        search.mockRejectedValue(new Error('db down'));
        const res = mockRes();
        await getAvailableLeagues(request({}), res);

        expect(res.status).toHaveBeenCalledWith(500);
    });
});
