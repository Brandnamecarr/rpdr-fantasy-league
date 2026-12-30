import prisma from '../db/prisma.client';
import { addBracket } from '../services/activeSeasons.service';
import { restoreDatabaseFromDump } from '../services/admin.service';
import { toEpisodeResult, toFanSurveyVotes, toFinaleResponse, toLeague, toRoster, withSeason } from '../util/relations/views';
import { queenIdsFor, queenPicks, seasonIdFor, userIdFor } from '../util/relations/resolve';
import { fanVotes, finaleRow, leagueRow, queenFindMany, queenId, queenRows, rosterRow, SEASON_ID } from './helpers/relationRows';

// Doc: #117: the relations layer turns names into IDs on the way in and rebuilds the API's shapes on the way out.

jest.mock('../db/prisma.client', () => {
    // Every model the restore touches answers deleteMany and createMany.
    const model = () => ({
        deleteMany: jest.fn(), createMany: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(), create: jest.fn(), updateMany: jest.fn(),
    });
    const names = [
        'user', 'membership', 'activeSeasons', 'bracket', 'queen', 'league', 'leagueMember', 'roster', 'rosterQueen',
        'leagueJoinRequest', 'joinRequestQueen', 'leagueInvite', 'notification', 'pointAdjustment', 'pointAdjustmentQueen',
        'pointAdjustmentScore', 'leagueHistory', 'rosterHistory', 'fanSurvey', 'fanSurveyData', 'fanSurveyVote',
        'seasonFinaleResponse', 'seasonFinaleVote', 'episodeResult', 'episodeResultQueen', 'episodeRosterScore',
        'fanSurveyHistory', 'fanSurveyDataHistory', 'weeklySurveyResult', 'workflowExecutionResults', 'workflowExecution', 'jobLease', 'surveyJob',
    ];
    return {
        __esModule: true,
        default: { $transaction: jest.fn(), $executeRaw: jest.fn(), ...Object.fromEntries(names.map(n => [n, model()])) },
    };
});
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('cheerio', () => ({}));
jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('HASH') }));

type M = jest.Mock;
const db = prisma as unknown as Record<string, Record<string, M>> & { $transaction: M; $executeRaw: M };

beforeEach(() => {
    jest.clearAllMocks();
    db.$transaction.mockImplementation(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as unknown[]));
});

describe('views rebuild the API shapes (#117)', () => {
    it('a league lists its members as emails, in join order, with its franchise and season', () => {
        const row = leagueRow({ id: 4, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'A@X.COM', users: ['A@X.COM', 'B@X.COM'], maxPlayers: 8 });
        expect(toLeague(row)).toMatchObject({ id: 4, franchise: 'USA', season: 19, owner: 'A@X.COM', users: ['A@X.COM', 'B@X.COM'], seasonId: SEASON_ID });
    });

    it('a roster lists its queens as names, in pick order', () => {
        const row = rosterRow({ recordId: 2, leagueName: 'Werk Room', username: 'A@X.COM', teamName: 'T', franchise: 'USA', season: 19, queens: ['Shea', 'Bob'], currentPoints: 5, pointUpdates: [5] });
        expect(toRoster(row)).toEqual({
            recordId: 2, leagueId: 1, leagueName: 'Werk Room', username: 'A@X.COM', teamName: 'T', franchise: 'USA', season: 19,
            queens: ['Shea', 'Bob'], currentPoints: 5, pointUpdates: [5],
        });
    });

    it('an episode result rebuilds every role list in order, empty lists included', () => {
        const result = toEpisodeResult({
            id: 1, seasonId: SEASON_ID, episode: 3, isSnatchGame: true, bracketId: 2, rescoredAt: null, createdAt: new Date(0),
            seasonRecord: { franchise: 'USA', season: 19 },
            bracket: { bracketName: 'A' },
            queens: [
                { role: 'TOP', queen: { name: 'Shea' } },
                { role: 'MAXI_WINNER', queen: { name: 'Shea' } },
                { role: 'TOP', queen: { name: 'Bob' } },
                { role: 'ELIMINATED', queen: { name: 'Naomi' } },
            ],
        } as never);
        expect(result).toMatchObject({
            franchise: 'USA', season: 19, episode: 3, isSnatchGame: true, bracketName: 'A',
            maxiWinner: ['Shea'], miniWinner: [], topQueens: ['Shea', 'Bob'], safeQueens: [], bottomQueens: [],
            lipSyncWinner: [], eliminated: ['Naomi'],
        });
    });

    it('fan survey votes become the named fields, null for a category nobody answered', () => {
        expect(toFanSurveyVotes(fanVotes({ queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob' }) as never))
            .toEqual({ queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob', iconicMoment: null, cringeMoment: null });
    });

    it('a finale response becomes the named fields', () => {
        const row = finaleRow(1, 'A@X.COM', 'USA', 19, { winner: 'Shea', runnerUp: 'Bob', missCongeniality: 'Bob', bestDressed: 'Shea', fanFavorite: 'Shea', tradeOfTheSeason: 'Bob', mostImproved: 'Naomi' });
        expect(toFinaleResponse(row as never)).toMatchObject({
            franchise: 'USA', season: 19, submittedBy: 'A@X.COM', winner: 'Shea', runnerUp: 'Bob', mostImproved: 'Naomi',
        });
    });

    it('an archived row keeps its franchise and season', () => {
        expect(withSeason({ id: 1, leagueName: 'Old', seasonRecord: { franchise: 'USA', season: 15 } }))
            .toEqual({ id: 1, leagueName: 'Old', franchise: 'USA', season: 15 });
    });
});

describe('resolvers turn names into IDs (#117)', () => {
    it('queenIdsFor keeps the order given and refuses a name outside the season', async () => {
        db.queen.findMany.mockImplementation(async ({ where }: { where: { name: { in: string[] } } }) =>
            queenRows(where.name.in.filter(n => n !== 'Trixie')));
        expect(await queenIdsFor(prisma, SEASON_ID, ['Bob', 'Shea'])).toEqual([queenId('Bob'), queenId('Shea')]);
        await expect(queenIdsFor(prisma, SEASON_ID, ['Bob', 'Trixie'])).rejects.toThrow('UNKNOWN_QUEEN');
        expect(queenPicks([queenId('Bob'), queenId('Shea')])).toEqual([{ queenId: queenId('Bob'), position: 1 }, { queenId: queenId('Shea'), position: 2 }]);
    });

    it('seasonIdFor and userIdFor throw a code the controllers map', async () => {
        db.activeSeasons.findUnique.mockResolvedValue(null);
        await expect(seasonIdFor(prisma, 'USA', 99)).rejects.toThrow('SEASON_NOT_FOUND');
        db.user.findUnique.mockResolvedValue(null);
        await expect(userIdFor(prisma, 'nobody@x.com')).rejects.toThrow('USER_NOT_FOUND');
        expect(db.user.findUnique).toHaveBeenCalledWith({ where: { email: 'NOBODY@X.COM' }, select: { id: true } });
    });
});

describe('addBracket puts each queen in one bracket (#117)', () => {
    beforeEach(() => {
        db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
        db.queen.findMany.mockImplementation(queenFindMany);
        db.bracket.create.mockResolvedValue({ bracketId: 2 });
        db.bracket.findUniqueOrThrow.mockResolvedValue({
            bracketId: 2, seasonId: SEASON_ID, bracketName: 'A', seasonRecord: { franchise: 'USA', season: 19 },
            queens: [{ name: 'Shea' }, { name: 'Bob' }],
        });
    });

    it('sets bracketId on queens in no bracket and returns the bracket with its queen names', async () => {
        db.queen.updateMany.mockResolvedValue({ count: 2 });
        const bracket = await addBracket('USA', 19, 'A', ['Shea', 'Bob']);
        expect(db.queen.updateMany).toHaveBeenCalledWith({
            where: { queenId: { in: [queenId('Shea'), queenId('Bob')] }, bracketId: null },
            data: { bracketId: 2 },
        });
        expect(bracket).toEqual({ bracketId: 2, franchise: 'USA', season: 19, bracketName: 'A', queens: ['Shea', 'Bob'] });
    });

    it('refuses, in the same transaction, a queen already in another bracket', async () => {
        db.queen.updateMany.mockResolvedValue({ count: 1 });
        await expect(addBracket('USA', 19, 'B', ['Shea', 'Bob'])).rejects.toThrow('QUEEN_IN_OTHER_BRACKET');
        expect(db.$transaction).toHaveBeenCalledTimes(1);
    });
});

describe('restoreDatabaseFromDump is all or nothing (#117)', () => {
    it('wipes, inserts and resets sequences inside one interactive transaction', async () => {
        await restoreDatabaseFromDump({ users: { records: [{ id: 1, email: 'A@X.COM' }] } } as never);

        expect(db.$transaction).toHaveBeenCalledTimes(1);
        const [fn, options] = db.$transaction.mock.calls[0];
        expect(typeof fn).toBe('function');
        expect(options).toMatchObject({ timeout: 300_000 });
        expect(db.user.createMany).toHaveBeenCalledWith({ data: [{ id: 1, email: 'A@X.COM', password: 'HASH' }] });
        // Children are wiped before parents: rosters before leagues, leagues before users.
        expect(db.roster.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(db.league.deleteMany.mock.invocationCallOrder[0]);
        expect(db.league.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(db.user.deleteMany.mock.invocationCallOrder[0]);
        expect(db.$executeRaw).toHaveBeenCalled();
    });

    it('rejects, so the transaction rolls back, when a table fails to insert', async () => {
        db.roster.createMany.mockRejectedValue(Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' }));

        await expect(restoreDatabaseFromDump({
            users: { records: [{ id: 1, email: 'A@X.COM' }] },
            rosters: { records: [{ recordId: 1, leagueId: 404, userId: 1, teamName: 'T', currentPoints: 0, pointUpdates: [] }] },
        } as never)).rejects.toThrow('Foreign key constraint failed');
        // Nothing ran after the failure: no later table and no sequence reset.
        expect(db.episodeResult.createMany).not.toHaveBeenCalled();
        expect(db.$executeRaw).not.toHaveBeenCalled();
    });
});
