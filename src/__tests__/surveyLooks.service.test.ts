import { getSurveyLooks } from '../services/surveyLooks.service';
import { listKeys } from '../util/aws/S3Manager';
import { getByFranchiseAndSeason } from '../services/queen.service';

jest.mock('../util/aws/S3Manager', () => ({ listKeys: jest.fn() }));
jest.mock('../services/queen.service', () => ({ getByFranchiseAndSeason: jest.fn() }));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockListKeys = listKeys as jest.MockedFunction<typeof listKeys>;
const mockGetQueens = getByFranchiseAndSeason as unknown as jest.Mock;

const prefix = 'images/Allstars/11/weekly-survey/7/';
const queen = (name: string) => ({ queenId: 1, franchise: 'Allstars', season: 11, name, status: 'ACTIVE', location: '' });

describe('getSurveyLooks', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockGetQueens.mockResolvedValue([queen('Jasmine Kennedie'), queen('Joey Jay'), queen('Shuga Cain')]);
    });

    it('lists the episode prefix and returns one look per queen, sorted, with public URLs', async () => {
        mockListKeys.mockResolvedValue([`${prefix}Shuga Cain.jpg`, `${prefix}Jasmine Kennedie.jpg`]);

        const looks = await getSurveyLooks('Allstars', 11, 7);

        expect(mockListKeys).toHaveBeenCalledWith(prefix);
        expect(looks).toEqual([
            {
                name: 'Jasmine Kennedie',
                imageKey: `${prefix}Jasmine Kennedie.jpg`,
                imageUrl: 'https://rpdr-fantasy-league.s3.us-west-2.amazonaws.com/images/Allstars/11/weekly-survey/7/Jasmine%20Kennedie.jpg',
            },
            {
                name: 'Shuga Cain',
                imageKey: `${prefix}Shuga Cain.jpg`,
                imageUrl: 'https://rpdr-fantasy-league.s3.us-west-2.amazonaws.com/images/Allstars/11/weekly-survey/7/Shuga%20Cain.jpg',
            },
        ]);
    });

    it('skips folder markers, non-images, subfolders and files that match no queen', async () => {
        mockListKeys.mockResolvedValue([
            prefix,
            `${prefix}notes.txt`,
            `${prefix}old/Joey Jay.jpg`,
            `${prefix}test.jpeg`,
            `${prefix}Joey Jay.jpg`,
        ]);

        const looks = await getSurveyLooks('Allstars', 11, 7);

        expect(looks.map(l => l.name)).toEqual(['Joey Jay']);
    });

    it('matches file names to queens case-insensitively and returns the DB name', async () => {
        mockListKeys.mockResolvedValue([`${prefix}joey jay.PNG`]);

        const looks = await getSurveyLooks('Allstars', 11, 7);

        expect(looks).toHaveLength(1);
        expect(looks[0].name).toBe('Joey Jay');
        expect(looks[0].imageKey).toBe(`${prefix}joey jay.PNG`);
    });

    it('keeps one look per queen when she has both a .jpg and a .png', async () => {
        mockListKeys.mockResolvedValue([`${prefix}Joey Jay.jpg`, `${prefix}Joey Jay.png`]);

        const looks = await getSurveyLooks('Allstars', 11, 7);

        expect(looks).toHaveLength(1);
        expect(looks[0].imageKey).toBe(`${prefix}Joey Jay.jpg`);
    });

    it('returns [] when nothing is uploaded yet', async () => {
        mockListKeys.mockResolvedValue([]);

        expect(await getSurveyLooks('Allstars', 11, 7)).toEqual([]);
    });

    it('rejects when S3 cannot be listed', async () => {
        mockListKeys.mockRejectedValue(new Error('Failed to list files in S3'));

        await expect(getSurveyLooks('Allstars', 11, 7)).rejects.toThrow('Failed to list files in S3');
    });
});
