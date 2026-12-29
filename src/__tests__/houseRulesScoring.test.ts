import { Request, Response } from 'express';
import { FlatRoster, rosterRow, queenFindMany, fanVotes, SEASON_ID, queenId } from './helpers/relationRows';
import prisma from '../db/prisma.client';
import { endOfSeasonUpdate as endOfSeasonRoute } from '../controllers/admin.controller';
import { submitFanSurvey as submitFanSurveyRoute } from '../controllers/leagueOps.controller';
import { computeFanSurvey, endOfSeasonUpdate, getTalliedFanSurveyResults } from '../services/leagueOps.service';
import { FanSurveyPoints, LeaguePointAwards, PointManipulation } from '../enums/enums';

// Doc: #48 (web): Iconic and Cringe Moment move to the weekly fan survey, and third and fourth place score at season end.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        roster: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
        queen: { findMany: jest.fn(), updateMany: jest.fn() },
        activeSeasons: { updateMany: jest.fn(), findUnique: jest.fn() },
        fanSurvey: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
        fanSurveyData: { findMany: jest.fn(), create: jest.fn() },
        bracket: { findFirst: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), resolveJoinRequestNotifications: jest.fn() }));

type M = jest.Mock;
const db = prisma as unknown as Record<string, Record<string, M>> & { $transaction: M };

const flatRoster = (overrides: Partial<FlatRoster> = {}): FlatRoster => ({
    recordId: 7, leagueName: 'Werk Room', username: 'A@X.COM', teamName: 'Team A', franchise: 'USA', season: 19,
    queens: ['Shea', 'Bob'], currentPoints: 100, pointUpdates: [40, 60], ...overrides,
});
const roster = (overrides: Partial<FlatRoster> = {}) => rosterRow(flatRoster(overrides));
// A flat fan survey response as fanSurveyData rows now hold it: one vote row per category (#117).
const response = (flat: Record<string, string | null>) => ({ votes: fanVotes(flat) });

const mockRes = () => {
    const res = {} as Response & { status: M; json: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res;
};

// The points set on the (single) roster by the last update
const pointsSet = () => { const calls = db.roster.update.mock.calls; return calls[calls.length - 1]?.[0].data.currentPoints.set; };

beforeEach(() => {
    jest.resetAllMocks();
    db.$transaction.mockImplementation(async (arg: unknown) =>
        typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as unknown[]));
    db.roster.update.mockImplementation(async ({ where, data }: { where: { recordId: number }; data: { currentPoints: { set: number } } }) =>
        roster({ recordId: where.recordId, currentPoints: data.currentPoints.set }));
    db.fanSurvey.updateMany.mockResolvedValue({ count: 1 });
    db.activeSeasons.findUnique.mockResolvedValue({ seasonId: SEASON_ID });
    db.queen.findMany.mockImplementation(queenFindMany);
});

describe('point values (#48)', () => {
    it('Iconic and Cringe Moment are fan survey categories; third and fourth place are season awards', () => {
        expect(FanSurveyPoints.ICONIC_MOMENT).toBe(15);
        expect(FanSurveyPoints.CRINGE_MOMENT).toBe(-5);
        expect(LeaguePointAwards.THIRD_PLACE).toBe(15);
        expect(LeaguePointAwards.FOURTH_PLACE).toBe(5);
        expect('BOTTOM_TWO_PLACEMENT' in PointManipulation).toBe(false);
    });
});

describe('fan survey Iconic and Cringe Moment (#48)', () => {
    const vote = { queenOfTheWeek: 'Shea', bottomOfTheWeek: 'Bob', lipSyncWinner: 'Shea', bestDressed: 'Shea', worstDressed: 'Bob' };

    beforeEach(() => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, computed: false });
        db.roster.findMany.mockResolvedValue([roster()]);
    });

    it('scores the plurality Iconic (+15) and Cringe (-5) queens', async () => {
        db.fanSurveyData.findMany.mockResolvedValue([response({ ...vote, iconicMoment: 'Shea', cringeMoment: 'Bob' })]);
        await computeFanSurvey('USA', 19, 3);
        // Shea: 10 + 20 + 20 + 15 = 65. Bob: -5 - 5 - 5 = -15.
        expect(pointsSet()).toBe(150);
    });

    it('scores every tied queen', async () => {
        db.fanSurveyData.findMany.mockResolvedValue([
            response({ ...vote, iconicMoment: 'Shea', cringeMoment: 'Bob' }),
            response({ ...vote, iconicMoment: 'Bob', cringeMoment: 'Bob' }),
        ]);
        await computeFanSurvey('USA', 19, 3);
        // As above, plus Bob's tied Iconic Moment (+15).
        expect(pointsSet()).toBe(165);
    });

    it('ignores the missing votes on responses from before #48', async () => {
        db.fanSurveyData.findMany.mockResolvedValue([response({ ...vote, iconicMoment: null, cringeMoment: null })]);
        await computeFanSurvey('USA', 19, 3);
        // Shea: 10 + 20 + 20 = 50. Bob: -5 - 5 = -10.
        expect(pointsSet()).toBe(140);
    });

    it('stores the new votes, and null when an older client leaves them out', async () => {
        db.fanSurvey.findUnique.mockResolvedValue({ id: 1, startDate: new Date(Date.now() - 1000), endDate: new Date(Date.now() + 60_000) });
        db.roster.findFirst.mockResolvedValue({ userId: 9 });
        db.fanSurveyData.create.mockResolvedValue({});
        const submit = (extra: object) => submitFanSurveyRoute(
            { body: { franchise: 'USA', season: 19, episode: 3, ...vote, ...extra }, user: { id: 1, email: 'a@x.com' } } as never, mockRes());

        // Doc: Each vote is a (category, queenId) row; a left-out category gets no row (#117).
        const categories = (call: number) => db.fanSurveyData.create.mock.calls[call][0].data.votes.create;

        await submit({ iconicMoment: 'Shea', cringeMoment: 'Bob' });
        expect(categories(0)).toEqual(expect.arrayContaining([
            { category: 'ICONIC_MOMENT', queenId: queenId('Shea') },
            { category: 'CRINGE_MOMENT', queenId: queenId('Bob') },
        ]));

        await submit({});
        expect(categories(1)).toHaveLength(5);
        expect(categories(1).map((v: { category: string }) => v.category)).not.toContain('ICONIC_MOMENT');
    });

    it('tallied results include both categories', async () => {
        db.fanSurvey.count.mockResolvedValue(1);
        db.fanSurvey.findMany.mockResolvedValue([{ episode: 1 }]);
        db.fanSurveyData.findMany.mockResolvedValue([{ survey: { episode: 1 }, ...response({ ...vote, iconicMoment: 'Shea', cringeMoment: 'Bob' }) }]);
        expect(await getTalliedFanSurveyResults('USA', 19)).toEqual([
            { episode: 1, queenOfTheWeek: ['Shea'], bottomOfTheWeek: ['Bob'], lipSyncWinner: ['Shea'], bestDressed: ['Shea'], worstDressed: ['Bob'], iconicMoment: ['Shea'], cringeMoment: ['Bob'] },
        ]);
    });
});

describe('end of season third and fourth place (#48)', () => {
    const queens = ['Shea', 'Bob', 'Kandy', 'Jinkx', 'Plane'];

    beforeEach(() => {
        db.roster.findMany.mockResolvedValue([roster({ queens })]);
        db.queen.findMany.mockResolvedValue(queens.map(name => ({ queenId: queenId(name), name, status: 'ACTIVE', location: '', seasonRecord: { franchise: 'USA', season: 19 } })));
    });

    it('awards +15 and +5 in place of the elimination penalty, and marks both eliminated', async () => {
        await endOfSeasonUpdate('USA', 19, 14, ['Shea'], ['Bob'], ['Kandy'], ['Jinkx']);
        // 50 + 30 + 15 + 5 - 15 (Plane, not placed)
        expect(pointsSet()).toBe(185);
        expect(db.queen.updateMany).toHaveBeenCalledWith({
            where: { seasonRecord: { franchise: 'USA', season: 19 }, name: { in: ['Kandy', 'Jinkx', 'Plane'] } },
            data: { status: 'ELIMINATED' },
        });
    });

    it('still penalizes every unplaced queen when third and fourth are left out', async () => {
        await endOfSeasonUpdate('USA', 19, 14, ['Shea'], ['Bob']);
        expect(pointsSet()).toBe(100 + 50 + 30 - 15 * 3);
    });

    it('POST /admin/endOfSeasonUpdate passes thirdPlace and fourthPlace through', async () => {
        const res = mockRes();
        await endOfSeasonRoute({ body: { franchise: 'USA', season: 19, episode: 14, winner: ['Shea'], runnerUp: ['Bob'], thirdPlace: ['Kandy'], fourthPlace: ['Jinkx'] } } as Request, res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(pointsSet()).toBe(185);
    });
});
