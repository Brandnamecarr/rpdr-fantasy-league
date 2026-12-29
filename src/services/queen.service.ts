import prisma from "../db/prisma.client";
import logger from "../util/logger/LoggerImpl";
import * as ENUMS from '../enums/enums';
import * as API_TYPES from '../types/api-types';
import { QueenStatus } from "@prisma/client";
import { Queen, queenInclude, toQueen } from '../util/relations/views';
import { seasonWhere, seasonIdFor } from '../util/relations/resolve';

// Doc: Queries the database for all queen records.
// Doc: Args: None
// Doc: Returns: Promise<Queen[]> - Array of all queen records
export const getAllQueens = async (): Promise<Queen[]> => {
    logger.debug('Queen.Service.ts: getAllQueens() - fetching all queen records');
    return (await prisma.queen.findMany({ include: queenInclude })).map(toQueen);
};

// Doc: Queries the database for all queen records matching a specific name (across all franchises/seasons).
// Doc: Args: name (string) - The queen's name
// Doc: Returns: Promise<Queen[]> - Array of queen records with matching name
export const getQueenByName = async (name: string): Promise<Queen[]> => {
    logger.debug('Queen.Service.ts: getQueenByName() - fetching queen records by name', {name});
    return (await prisma.queen.findMany({ where: { name }, include: queenInclude })).map(toQueen);
};

// Doc: Queries the database for all queens in a specific franchise and season.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<Queen[]> - Array of queen records matching franchise and season
export const getByFranchiseAndSeason = async (franchise: string, season: number): Promise<Queen[]> => {
    logger.debug('Queen.Service.ts: getByFranchiseAndSeason() - fetching queens', {franchise, season});
    return (await prisma.queen.findMany({ where: seasonWhere(franchise, season), include: queenInclude })).map(toQueen);
};

// Doc: Queries the database for a specific queen's record including status.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number, name (string) - The queen's name
// Doc: Returns: Promise<Queen[]> - Array of queen records matching all criteria
export const getQueenStatus = async (franchise: string, season: number, name: string): Promise<Queen[]> => {
    logger.debug('Queen.Service.ts: getQueenStatus() - fetching queen status', {franchise, season, name});
    return (await prisma.queen.findMany({ where: { name, ...seasonWhere(franchise, season) }, include: queenInclude })).map(toQueen);
};

// Doc: Creates a new queen record in the database.
// Doc: Args: name (string) - The queen's name, franchise (string) - The franchise name, season (number) - The season number, location (string) - The queen's location/origin, status (QueenStatus) - The queen's status
// Doc: Throws 'SEASON_NOT_FOUND' when the franchise and season has no ActiveSeasons row (#117).
// Doc: Returns: Promise<Queen> - The created queen record
export const addNewQueen = async (name: string, franchise: string, season: number, location: string, status: QueenStatus): Promise<Queen> => {
    logger.debug('Queen.Service.ts: addNewQueen() - inserting new queen record', {name, franchise, season, location, status});
    const seasonId = await seasonIdFor(prisma, franchise, season);
    return toQueen(await prisma.queen.create({
        data: { name, location, status, seasonId },
        include: queenInclude,
    }));
};

// Doc: Creates multiple queen records in the database in bulk, skipping duplicates.
// Doc: Args: queenData (API_TYPES.QueenInput[]) - Array of queen data objects to insert
// Doc: Throws 'SEASON_NOT_FOUND' when any queen's franchise and season has no ActiveSeasons row (#117); nothing is inserted then.
// Doc: Returns: Promise<BatchPayload> - Count of created records
export const addNewQueens = async (queenData: API_TYPES.QueenInput[]) => {
    logger.debug('Queen.Service.ts: addNewQueens() - bulk inserting queen records', {count: queenData.length});
    const seasonIds = new Map<string, number>();
    for (const q of queenData) {
        const key = `${q.franchise}|${Number(q.season)}`;
        if (!seasonIds.has(key)) seasonIds.set(key, await seasonIdFor(prisma, q.franchise, Number(q.season)));
    }
    return prisma.queen.createMany({
        data: queenData.map(q => ({
            name: q.name, location: q.location, status: q.status,
            seasonId: seasonIds.get(`${q.franchise}|${Number(q.season)}`)!,
        })),
        skipDuplicates: true,
    });
};

// Doc: Updates the status of queens matching the specified criteria.
// Doc: Args: name (string) - The queen's name, franchise (string) - The franchise name, season (number) - The season number, status (QueenStatus) - The new status
// Doc: Returns: Promise<BatchPayload> - Count of updated records
export const updateQueenStatus = async (name: string, franchise: string, season: number, status: QueenStatus) => {
    logger.info('Queen.Service.ts: updateQueenStatus() - updating status', {name, franchise, season, newStatus: status});
    // returns a count //
    return await prisma.queen.updateMany({
        where: { name, ...seasonWhere(franchise, season) },
        data: {
            status: status,
        },
    });
};

// Doc: Queries the database for a queen's record to find their ID.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number, name (string) - The queen's name
// Doc: Returns: Promise<Queen[]> - Array of queen records matching all criteria
export const findQueenId = async (franchise: string, season: number, name: string): Promise<Queen[]> => {
    logger.debug('Queen.Service.ts: findQueenId() - looking up queenId', {franchise, season, name});
    return (await prisma.queen.findMany({ where: { name, ...seasonWhere(franchise, season) }, include: queenInclude })).map(toQueen);
};