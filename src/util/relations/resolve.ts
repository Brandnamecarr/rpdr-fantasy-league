// Doc: #117: the API speaks names and emails; the database links by ID. These helpers turn one into the other.
// Doc: Each throws the error code the controllers already map to a status.
import { Prisma } from '@prisma/client';
import prisma from '../../db/prisma.client';
import { normalizeEmail } from '../email/normalizeEmail';

type Db = Prisma.TransactionClient | typeof prisma;

// Doc: A league's (franchise, season) as a relation filter, for any model with a seasonRecord relation.
export const seasonWhere = (franchise: string, season: number) => ({ seasonRecord: { franchise, season } });

// Doc: A league by its API key (#116) as a filter. League names are unique per season, so findFirst finds at most one.
export const leagueWhere = (key: { leagueName: string; franchise: string; season: number }) => ({
    leagueName: key.leagueName,
    seasonRecord: { franchise: key.franchise, season: key.season },
});

// Doc: The season's ID, or null when no ActiveSeasons row exists for it.
export const findSeasonId = async (db: Db, franchise: string, season: number): Promise<number | null> => {
    const row = await db.activeSeasons.findUnique({ where: { franchise_season: { franchise, season } }, select: { seasonId: true } });
    return row?.seasonId ?? null;
};

// Doc: The season's ID. Throws 'SEASON_NOT_FOUND'.
export const seasonIdFor = async (db: Db, franchise: string, season: number): Promise<number> => {
    const id = await findSeasonId(db, franchise, season);
    if (id === null) throw new Error('SEASON_NOT_FOUND');
    return id;
};

// Doc: Maps each known name of a season's queens to its ID. Names not in the season are missing from the map.
export const queenIdMap = async (db: Db, seasonId: number, names: readonly string[]): Promise<Map<string, number>> => {
    if (names.length === 0) return new Map();
    const rows = await db.queen.findMany({ where: { seasonId, name: { in: [...new Set(names)] } }, select: { queenId: true, name: true } });
    return new Map(rows.map(q => [q.name, q.queenId]));
};

// Doc: The IDs of the named queens of a season, in the order given. Throws 'UNKNOWN_QUEEN' when a name isn't in the season.
export const queenIdsFor = async (db: Db, seasonId: number, names: readonly string[]): Promise<number[]> => {
    const ids = await queenIdMap(db, seasonId, names);
    const missing = names.filter(n => !ids.has(n));
    if (missing.length > 0) throw new Error('UNKNOWN_QUEEN');
    return names.map(n => ids.get(n)!);
};

// Doc: The user's ID for an email (normalized). Throws 'USER_NOT_FOUND'.
export const userIdFor = async (db: Db, email: string): Promise<number> => {
    const user = await db.user.findUnique({ where: { email: normalizeEmail(email) }, select: { id: true } });
    if (!user) throw new Error('USER_NOT_FOUND');
    return user.id;
};

// Doc: Rows for a join table of queens, keeping the given order in `position` (1-based).
export const queenPicks = (queenIds: readonly number[]) => queenIds.map((queenId, i) => ({ queenId, position: i + 1 }));
