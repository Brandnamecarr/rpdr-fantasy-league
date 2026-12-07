import logger from '../util/logger/LoggerImpl';
import { listKeys } from '../util/aws/S3Manager';
import { buildLookImagePrefix, buildPublicImageUrl } from '../util/aws/lookImages';
import { getByFranchiseAndSeason } from './queen.service';
import { SurveyLook } from '../types/api-types';

const IMAGE_EXTENSION = /\.(jpe?g|png|webp|gif)$/i;

// Doc: Lowercases and trims a name for matching an S3 file name to a DB queen name.
const normalizeName = (name: string): string => name.trim().toLowerCase();

// Doc: Lists the runway looks uploaded for one episode (by LookFinder, or by hand) and returns one entry per
// Doc: queen, using the DB queen's exact name, sorted by name. Files that aren't images, sit in a subfolder, or
// Doc: don't match a queen of that franchise/season (e.g. a stray test.jpeg) are skipped and logged.
// Doc: Returns [] when nothing has been uploaded for the episode yet. Throws if S3 or the DB can't be read.
export const getSurveyLooks = async (franchise: string, season: number, episode: number): Promise<SurveyLook[]> => {
    const prefix = buildLookImagePrefix(franchise, season, episode);
    const [keys, queens] = await Promise.all([
        listKeys(prefix),
        getByFranchiseAndSeason(franchise, season),
    ]);

    const queenNames = new Map((queens ?? []).map(q => [normalizeName(q.name), q.name]));
    const looks = new Map<string, SurveyLook>();
    const skipped: string[] = [];

    for (const key of keys) {
        const fileName = key.slice(prefix.length);
        if (!fileName || fileName.includes('/') || !IMAGE_EXTENSION.test(fileName)) {
            if (fileName) skipped.push(key);
            continue;
        }

        const name = queenNames.get(normalizeName(fileName.replace(IMAGE_EXTENSION, '')));
        if (!name) {
            skipped.push(key);
            continue;
        }
        // Keep the first file per queen; listKeys returns keys in lexical order, so .jpg wins over .png
        if (!looks.has(name)) {
            looks.set(name, { name, imageKey: key, imageUrl: buildPublicImageUrl(key) });
        }
    }

    if (skipped.length > 0) {
        logger.warn('SurveyLooks.Service.ts: getSurveyLooks() - skipped files that are not a queen look', { prefix, skipped });
    }
    logger.debug('SurveyLooks.Service.ts: getSurveyLooks() - listed looks', { prefix, count: looks.size });

    return [...looks.values()].sort((a, b) => a.name.localeCompare(b.name));
};
