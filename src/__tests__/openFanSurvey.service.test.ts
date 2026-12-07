import { openFanSurvey } from '../services/leagueOps.service';
import prisma from '../db/prisma.client';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: { fanSurvey: { upsert: jest.fn() } },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockUpsert = prisma.fanSurvey.upsert as unknown as jest.Mock;
const start = new Date('2026-12-06T00:00:00Z');
const end = new Date('2026-12-12T00:00:00Z');
const where = { franchise_season_episode: { franchise: 'Allstars', season: 11, episode: 7 } };

describe('openFanSurvey', () => {
    beforeEach(() => { mockUpsert.mockReset(); });

    it('saves the runway theme on create and update when one is given', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end, 'Paris, France');

        expect(mockUpsert).toHaveBeenCalledWith({
            where,
            create: { franchise: 'Allstars', season: 11, episode: 7, startDate: start, endDate: end, runwayTheme: 'Paris, France' },
            update: { startDate: start, endDate: end, runwayTheme: 'Paris, France' },
        });
    });

    it('leaves an existing theme alone when none is given', async () => {
        await openFanSurvey('Allstars', 11, 7, start, end);

        const { update } = mockUpsert.mock.calls[0][0];
        expect(update).toEqual({ startDate: start, endDate: end });
        expect('runwayTheme' in update).toBe(false);
    });
});
