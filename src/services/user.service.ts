import prisma from "../db/prisma.client";
import logger from "../util/logger/LoggerImpl";
import { normalizeEmail, normalizeEmails } from '../util/email/normalizeEmail';
import {League, User, Roster} from '@prisma/client';

// Doc: Queries the database for all user records.
// Doc: Args: None
// Doc: Returns: Promise<User[]> - Array of all user records
export const getUsers = () => {
    logger.debug('User.Service.ts: fetching all users from database');
    // Doc: Explicit select: never return the password hash to a client.
    return prisma.user.findMany({
        select: { id: true, email: true, displayName: true, isAdmin: true, createdAt: true },
    });
};

// Doc: Queries the database for all user email addresses.
// Doc: Args: None
// Doc: Returns: Promise<{email: string}[]> - Array of objects containing email addresses
export const getAllEmails = () => {
    logger.debug('User.Service.ts: fetching all usernames from db');
    return prisma.user.findMany({
        select: {
            email: true,
        },
    });
};

// Doc: Creates a new user record in the database with email and hashed password.
// Doc: Args: email (string) - User's email address, password (string) - User's hashed password
// Doc: Returns: Promise<Omit<User, 'password'>> - The created user record, without the password hash
export const createUser = (email: string, password: string, displayName?: string | null) => {
    const normalizedEmail = normalizeEmail(email);
    logger.debug('User.Service.ts: creating user: ', {email: normalizedEmail});
    return prisma.user.create({
        data: {
            email: normalizedEmail,
            password: password,
            ...(displayName ? { displayName } : {}),
        },
        // Doc: Explicit select: POST /users/create returns this record, so never include the password hash.
        select: { id: true, email: true, displayName: true, isAdmin: true, createdAt: true },
    });
};

// Doc: Queries the database for a specific user by email address.
// Doc: Args: email (string) - The user's email address
// Doc: Returns: Promise<User | null> - The user record or null if not found
export const getUserByName = async (email: string) => {
    const normalizedEmail = normalizeEmail(email);
    logger.debug('User.Service.ts: finding user in database: ', {email: normalizedEmail});
    return prisma.user.findUnique({
        where: {
            email: normalizedEmail,
        },
    });
};

// Doc: Loads a user's complete record including owned leagues, joined leagues, and rosters (deduplicated).
// Doc: Args: email (string) - The user's email address
// Doc: Returns: Promise<{userRecord: User, leagues: League[], rosters: Roster[]} | undefined> - Object containing user data, leagues, and rosters or undefined if user not found
export const getUserRecord = async (email: string) => {
    logger.debug('User.Service.ts: finding all user records in database: ', {email: email});
    let userRecord = await getUserByName(email);

    if(!userRecord) {
        logger.error('User.Service.ts: unable to find user in database: ', {email: email});
        return;
    }

 // Create the two primary league queries (Promises)
    const ownedLeaguesPromise = prisma.league.findMany({
        where: {
            owner: userRecord.email,
        },
    });

    const joinedLeaguesPromise = prisma.league.findMany({
        where: {
            users: {
                has: userRecord.email,
            },
        },
    });

    // Await both promises concurrently for optimal performance
    const [ownedLeaguesData, joinedLeaguesData] = await Promise.all([
        ownedLeaguesPromise,
        joinedLeaguesPromise
    ]);

    // --- Deduplication and Aggregation ---

    // Combine all league results. Note: A league can be both owned and joined.
    const allLeagues = [...ownedLeaguesData, ...joinedLeaguesData];
    
    // Use a Map to deduplicate leagues by their unique ID
    const leagueMap = new Map<number, League>(); // Assuming 'League' has an 'id' field
    allLeagues.forEach(league => leagueMap.set(league.id, league));
    const uniqueLeagues = Array.from(leagueMap.values());
    
    // --- Roster Lookup ---

    // Load the user's Roster records for their unique leagues. A league is keyed by name, franchise
    // and season (#116), since the same name can be reused in another season.
    const userRosters = uniqueLeagues.length === 0 ? [] : await prisma.roster.findMany({
        where: {
            username: userRecord.email, // Filter by the specific user
            OR: uniqueLeagues.map(league => ({ leagueName: league.leagueName, franchise: league.franchise, season: league.season })),
        },
    });

    // --- Return Combined Data ---
    // Doc: Strip the password hash; this record is returned to the client by GET /users/getUserRecord.
    const { password: _password, ...safeUserRecord } = userRecord;
    let collectedData = {
        userRecord: safeUserRecord,
        leagues: uniqueLeagues,
        rosters: userRosters
    };

    return collectedData;
};

// Doc: Retrieves display names for a list of user emails.
// Doc: Args: emails (string[]) - Array of email addresses to look up
// Doc: Returns: Promise<{email: string, displayName: string | null}[]> - Array of email/displayName pairs
export const getDisplayNames = async (emails: string[]) => {
    logger.debug('User.Service.ts: getDisplayNames() - fetching display names', {count: emails.length});
    return prisma.user.findMany({
        where: { email: { in: normalizeEmails(emails) } },
        select: { email: true, displayName: true },
    });
};

// Doc: Updates a user's display name in the database.
// Doc: Args: email (string) - The user's email address, displayName (string) - The new display name
// Doc: Returns: Promise<User> - The updated user record
export const updateDisplayName = async (email: string, displayName: string) => {
    logger.debug("User.Service.ts: Updating displayName for: ", {email});
    return prisma.user.update({
        where: { email: normalizeEmail(email) },
        data: { displayName },
    });
};

// Doc: Sets (or clears) a user's isAdmin flag.
// Doc: Args: email (string) - The user's email address, isAdmin (boolean) - The new isAdmin value
// Doc: Returns: Promise<User> - The updated user record
export const setAdmin = async (email: string, isAdmin: boolean) => {
    const normalizedEmail = normalizeEmail(email);
    logger.debug('User.Service.ts: setAdmin() - updating isAdmin', {email: normalizedEmail, isAdmin});
    return prisma.user.update({
        where: { email: normalizedEmail },
        data: { isAdmin },
    });
};

// Doc: Updates a user's password in the database with a new hashed password.
// Doc: Args: email (string) - The user's email address, newHashedPassword (string) - The new hashed password
// Doc: Returns: Promise<User> - The updated user record
export const updatePassword = async (email: string, newHashedPassword: string) => {
    logger.debug("User.Service.ts: Updating password with payload: ", {email: email});
    return await prisma.user.update({
        where: {
            email: normalizeEmail(email),
        },
        data: {
            password: newHashedPassword,
        },
    });
};