import prisma from "../db/prisma.client";
import logger from "../util/logger/LoggerImpl";

import { ActivityStatus, BracketName } from "@prisma/client";
import { Bracket, bracketInclude, toBracket } from '../util/relations/views';
import { seasonWhere, seasonIdFor, queenIdsFor } from '../util/relations/resolve';

// Doc: Queries the database for all active seasons (activityStatus = 'ACTIVE').
// Doc: Args: None
// Doc: Returns: Promise<ActiveSeasons[]> - Array of active season records
export const getActiveSeasons = () => {
    logger.debug('ActiveSeasons.Service.ts: getActiveSeasons() - fetching all ACTIVE seasons');
    return prisma.activeSeasons.findMany({
        where: {
            activityStatus: 'ACTIVE',
        },
    });
};

// Doc: Queries the database for all upcoming seasons (activityStatus = 'UPCOMING' — a season that
// Doc: hasn't started airing yet). Distinct from 'INACTIVE', which now means "closed/archived" (see
// Doc: league.service.ts's archiveLeagueSeason()) — the two used to be the same value, which caused a
// Doc: just-closed season to incorrectly reappear here as "upcoming".
// Doc: Args: None
// Doc: Returns: Promise<ActiveSeasons[]> - Array of upcoming season records
export const getUpcomingSeasons = () => {
    logger.debug('ActiveSeasons.Service.ts: getUpcomingSeasons() - fetching all UPCOMING seasons');
    return prisma.activeSeasons.findMany({
        where: {
            activityStatus: 'UPCOMING',
        },
        orderBy: [{ franchise: 'asc' }, { season: 'asc' }],
    });
};

// Doc: Queries the database for all season records regardless of activity status.
// Doc: Args: None
// Doc: Returns: Promise<ActiveSeasons[]> - Array of all season records
export const getAllSeasons = () => {
    logger.debug('ActiveSeasons.Service.ts: getAllSeasons() - fetching all season records');
    return prisma.activeSeasons.findMany();
};

// Doc: Creates a new season record in the database.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<ActiveSeasons> - The created season record
export const addSeason = (franchise: string, season: number, isUsingBrackets?: boolean, bracketCount?: number, startDate?: Date, endDate?: Date) => {
    logger.info('ActiveSeasons.Service.ts: addSeason() - creating new season record', {franchise, season, isUsingBrackets, bracketCount});
    return prisma.activeSeasons.create({
        data: {
            franchise,
            season,
            ...(isUsingBrackets !== undefined && { isUsingBrackets }),
            ...(bracketCount !== undefined && { bracketCount }),
            ...(startDate !== undefined && { startDate }),
            ...(endDate !== undefined && { endDate }),
        },
    });
};

// Doc: Creates a bracket and puts the named queens in it (Queen.bracketId, #117). A queen is in at most one bracket.
// Doc: Throws: 'SEASON_NOT_FOUND', 'UNKNOWN_QUEEN' (not a queen of the season), 'QUEEN_IN_OTHER_BRACKET', or P2002 for a
// Doc: bracket name the season already has. Nothing is written when it throws.
export const addBracket = async (franchise: string, season: number, bracketName: BracketName, queens: string[]): Promise<Bracket> => {
    logger.info('ActiveSeasons.Service.ts: addBracket() - creating bracket record', {franchise, season, bracketName, queensCount: queens.length});
    return prisma.$transaction(async (tx) => {
        const seasonId = await seasonIdFor(tx, franchise, season);
        const queenIds = await queenIdsFor(tx, seasonId, queens);
        const bracket = await tx.bracket.create({ data: { seasonId, bracketName } });
        // Doc: Only queens in no bracket move, so a queen already in another bracket leaves the count short.
        const { count } = await tx.queen.updateMany({
            where: { queenId: { in: queenIds }, bracketId: null },
            data: { bracketId: bracket.bracketId },
        });
        if (count !== new Set(queenIds).size) throw new Error('QUEEN_IN_OTHER_BRACKET');
        return toBracket(await tx.bracket.findUniqueOrThrow({ where: { bracketId: bracket.bracketId }, include: bracketInclude }));
    });
};

export const getBrackets = async (franchise: string, season: number): Promise<Bracket[]> => {
    logger.debug('ActiveSeasons.Service.ts: getBrackets() - fetching brackets', {franchise, season});
    const rows = await prisma.bracket.findMany({
        where: seasonWhere(franchise, season),
        include: bracketInclude,
        orderBy: { bracketName: 'asc' },
    });
    return rows.map(toBracket);
};

// Doc: Updates the activity status (and optionally dates) of a season in the database. It never sets
// Doc: INACTIVE: archiving a season is irreversible and only POST /admin/closeSeason does it (#122), after the
// Doc: finale poll is scored. The controller refuses INACTIVE with 400; this throws if it is passed anyway.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number, status (ActivityStatus) - The new activity status
// Doc: Returns: Promise<ActiveSeasons> - The updated season record
export const updateSeason = async (franchise: string, season: number, status: ActivityStatus, startDate?: Date, endDate?: Date) => {
    logger.info('ActiveSeasons.Service.ts: updateSeason() - updating season status', {franchise, season, newStatus: status});

    if (status === ActivityStatus.INACTIVE) {
        throw new Error('updateSeason cannot set INACTIVE; use closeSeason');
    }

    return await prisma.activeSeasons.update({
        where: {
            franchise_season: {
                franchise: franchise,
                season: season,
            },
        },
        data: {
            activityStatus: status,
            ...(startDate !== undefined && { startDate }),
            ...(endDate !== undefined && { endDate }),
        },
    });
};

export const getSeasonRecord = (franchise: string, season: number) => {
    return prisma.activeSeasons.findUnique({
        where: { franchise_season: { franchise, season } },
    });
};

// Doc: Upserts an upcoming season's premiere date — creates the ActiveSeasons record (as UPCOMING,
// Doc: the schema default) if it doesn't exist yet, or updates premiereDate on the existing record without touching its
// Doc: activityStatus (so this never demotes a season that's already ACTIVE). Meant to be called by
// Doc: the FetchUpcomingSeasons workflow (src/workflows/fetchUpcomingSeasons.ts) once its data source
// Doc: is chosen — not exposed over HTTP, since the workflow calls it directly in-process.
// Doc: Args: franchise (string), season (number), premiereDate (string | undefined) - e.g. "2027-01-02"
// Doc: Returns: Promise<ActiveSeasons> - The created or updated season record
export const setUpcomingSeason = (franchise: string, season: number, premiereDate?: string) => {
    logger.info('ActiveSeasons.Service.ts: setUpcomingSeason() - upserting upcoming season', {franchise, season, premiereDate});
    return prisma.activeSeasons.upsert({
        where: { franchise_season: { franchise, season } },
        update: { ...(premiereDate !== undefined && { premiereDate }) },
        create: { franchise, season, premiereDate },
    });
};

// Doc: Length of the season finale survey window, in days before a season's endDate.
export const SEASON_FINALE_SURVEY_WINDOW_DAYS = 7;

// Doc: Computes the season finale survey window for a season's endDate: opens
// Doc: SEASON_FINALE_SURVEY_WINDOW_DAYS before endDate, closes at endDate. Returns null if
// Doc: endDate is not set (no window to enforce). Shared by getFinaleEligibleSeasons (DB-level
// Doc: filter, below) and submitSeasonFinale (per-request enforcement) so the two can't drift.
// Doc: Args: endDate (Date | null | undefined)
// Doc: Returns: { opensAt: Date; closesAt: Date } | null
export const getSurveyWindow = (endDate: Date | null | undefined): { opensAt: Date; closesAt: Date } | null => {
    if (!endDate) return null;
    const closesAt = new Date(endDate);
    const opensAt = new Date(closesAt);
    opensAt.setDate(opensAt.getDate() - SEASON_FINALE_SURVEY_WINDOW_DAYS);
    return { opensAt, closesAt };
};

// Doc: Returns ACTIVE seasons where today falls within the last SEASON_FINALE_SURVEY_WINDOW_DAYS days before endDate.
export const getFinaleEligibleSeasons = () => {
    const now = new Date();
    const windowEnd = new Date(now);
    windowEnd.setDate(windowEnd.getDate() + SEASON_FINALE_SURVEY_WINDOW_DAYS);
    return prisma.activeSeasons.findMany({
        where: {
            activityStatus: 'ACTIVE',
            endDate: {
                gte: now,
                lte: windowEnd,
            },
        },
    });
};