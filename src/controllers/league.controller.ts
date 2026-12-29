import { Request, Response } from "express";
import * as leagueService from "../services/league.service";
import logger from "../util/logger/LoggerImpl";
// SUBSCRIPTION-SHELVED: see #159
// import { isOverFreeLeagueLimit } from "../services/subscription.service";
import { AuthRequest, CreateLeagueInput, LeagueNameTakenResponse } from "../types/api-types";
import { QueenSelectionMode } from "@prisma/client";
import { isQueensAbsentOrEmpty, validateRegistrationQueens } from "../services/leagueOps.service";
import { normalizeEmail } from "../util/email/normalizeEmail";
import { LeagueKey, readLeagueKey, LEAGUE_KEY_REQUIRED, isUniqueViolation } from "../util/league/leagueKey";

// Doc: Retrieves a specific league record by league name, franchise, and season, for its owner, a member or an admin only (#169).
// Doc: Args: req (AuthRequest) - body {leagueName: string, franchise: string, season: number}; caller from req.user.email
// Doc: Returns: 200 League; 400 without the full key; 403 for anyone else; 404 unknown league
// Doc: Route: POST /league/getLeague
export const getLeague = async (req: AuthRequest<Partial<LeagueKey>>, res: Response) => {
    const {leagueName, franchise, season} = req.body;
    logger.debug('League.Controller.ts: getLeague() with param: ', {leagueName: leagueName, franchise: franchise, season: season});
    const key = readLeagueKey(req.body);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    try {
        const leagueRecord = await leagueService.getLeagueForViewer(req.user!.email, key);
        if(!leagueRecord) {
            logger.error('League.Controller.ts: did not get any records back');
            return res.status(404).json({Error: `Did not find any leagues with name ${leagueName}`});
        }
        logger.debug('League.Controller.ts: successfully loaded record from database');
        res.json(leagueRecord);
    } catch (error) {
        if ((error as Error)?.message === 'NOT_A_MEMBER') {
            return res.status(403).json({ Error: "Only the league's members can see this league" });
        }
        logger.error('League.Controller.ts: error loading record returning 500: ', {error});
        res.status(500).json({Error: 'Error getting league by name'});
    }
};

// Doc: Tells whether a league name is used in a franchise and season, and returns no other league data (#169).
// Doc: Args: req (AuthRequest) - query ?franchise=&season=&leagueName=
// Doc: Returns: 200 { taken: boolean }; 400 without all three; 500 on a lookup failure
// Doc: Route: GET /league/isLeagueNameTaken
export const isLeagueNameTaken = async (req: AuthRequest, res: Response) => {
    const key = readLeagueKey(req.query);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    try {
        const taken = await leagueService.isLeagueNameTaken(key);
        const body: LeagueNameTakenResponse = { taken };
        return res.status(200).json(body);
    } catch (error) {
        logger.error('League.Controller.ts: isLeagueNameTaken() failed', {error});
        return res.status(500).json({ Error: 'Unable to check the league name' });
    }
};

// Doc: Retrieves all leagues from the database (mostly for internal testing purposes).
// Doc: Args: req (Request) - Express request object, res (Response) - Express response object
// Doc: Route: Likely GET /leagues
export const getAllLeagues = async (req: Request, res: Response) => {
    try {
        const leagues = await leagueService.getAllLeagues();
        if(!leagues) {
            return res.status(404).json({Error: `Didn't find any leagues in database`});
        }
        logger.debug('League.Controller.ts: returning all leagues in getAllLeagues()');
        res.status(200).json(leagues);
    } catch (error) {
        logger.error('League.Controller.ts: Error fetching all leagues: ', {error});
        res.status(500).json({Error: 'Error getting all leagues'});
    }
};

// Doc: Retrieves all leagues the caller is a member of. The caller comes from the JWT; an `email` query param is ignored.
// Doc: Route: GET /league/allUserLeagues
export const getLeaguesByUser = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    try {
        let response = await leagueService.getLeaguesByUser(email);
        if(!response) {
            return res.status(404).json({Error: `No Leagues found for ${email}`})
        }
        return res.status(200).json(response);
    } catch(error) {
        logger.error('League.Controller.ts: error in getLeaguesByUser(): ', {error: error});
        res.status(500).json({Error: `Error completing getLeaguesByUser for ${email}`});
    }
};

// Doc: Creates a new league owned by the caller (from the JWT) and adds the owner to the users array.
// Doc: Body: {leagueName, users, maxPlayers, maxQueensPerTeam, teamName, franchise, season, queens, queenSelectionMode?: 'OPEN' | 'MANUAL'}.
// Doc: maxQueensPerTeam is the exact number of queens each team picks (per bracket in a bracket season). An `owner` field is ignored.
// Doc: Returns: 400 when queenSelectionMode or maxQueensPerTeam is invalid, when a MANUAL create sends queens,
// Doc: or when an OPEN create's queens don't match the exact count
// Doc: Route: POST /league/createLeague
export const createLeague = async (req: AuthRequest<CreateLeagueInput>, res: Response) => {
    const {leagueName, maxPlayers, maxQueensPerTeam, teamName, franchise, season, queens, queenSelectionMode} = req.body;
    // Doc: The owner is always the caller from the JWT; an `owner` in the body is ignored (#105).
    const owner = req.user!.email;
    const users = Array.isArray(req.body.users) ? [...req.body.users] : [];

    const mode = queenSelectionMode ?? QueenSelectionMode.OPEN;
    if (!(Object.values(QueenSelectionMode) as unknown[]).includes(mode)) {
        return res.status(400).json({ Error: "queenSelectionMode must be 'OPEN' or 'MANUAL'" });
    }
    if (mode === QueenSelectionMode.MANUAL && !isQueensAbsentOrEmpty(queens)) {
        return res.status(400).json({ Error: 'In a Manual league the owner assigns queens, so leave queens empty' });
    }

    if (!Number.isInteger(maxQueensPerTeam) || maxQueensPerTeam < 1) {
        return res.status(400).json({ Error: 'maxQueensPerTeam must be a whole number of at least 1' });
    }
    if (mode === QueenSelectionMode.OPEN) {
        // Doc: OPEN: the owner must pick exactly maxQueensPerTeam queens (per bracket in a bracket season) (#56).
        const queenError = await validateRegistrationQueens({ franchise, season: Number(season), maxQueensPerTeam, queenSelectionMode: mode }, queens);
        if (queenError) {
            logger.error('League.Controller.ts: createLeague() - queen validation failed', {queenError});
            return res.status(400).json({ Error: queenError });
        }
    }

    if(!users.some(u => typeof u === 'string' && normalizeEmail(u) === owner)) {
        users.push(owner);
    }

    logger.debug('League.Controller.ts: payload in createLeague(): ', {leaguename: leagueName, owner, users, maxPlayers, maxQueensPerTeam, franchise, season, queenSelectionMode: mode});
    try {
        // SUBSCRIPTION-SHELVED: see #159
        // // Doc: League ownership counts toward the same 1-league free-tier cap as membership.
        // // Doc: Paying members (hasActiveMembership) are exempt. See subscription.service.ts's isOverFreeLeagueLimit().
        // if (await isOverFreeLeagueLimit(owner)) {
        //     logger.error('League.Controller.ts: createLeague() - owner is over the free-tier league limit', {owner, leagueName});
        //     return res.status(403).json({ Error: 'FREE_TIER_LEAGUE_LIMIT' });
        // }

        const league = await leagueService.createLeague(leagueName, owner, users, maxPlayers, maxQueensPerTeam, franchise, season, teamName, mode === QueenSelectionMode.MANUAL ? [] : (queens as string[]), mode);
        logger.debug('League.Controller.ts: creating league with status 201');
        logger.debug('Created league: ', {league: league});
        res.status(201).json(league);
    } catch (error) {
        if (isUniqueViolation(error)) {
            // Doc: League names are unique per franchise and season (#116).
            return res.status(409).json({ Error: `A league named ${leagueName} already exists for this season` });
        }
        const code = error instanceof Error ? error.message : '';
        if (code === 'SEASON_NOT_FOUND') return res.status(400).json({ Error: `There is no ${franchise} season ${season}` });
        if (code === 'USER_NOT_FOUND') return res.status(400).json({ Error: 'Every member must have an account' });
        if (code === 'UNKNOWN_QUEEN') return res.status(400).json({ Error: "Every queen must be from this league's franchise and season" });
        logger.error('League.Controller.ts: Error creating league: ', {error: error});
        res.status(500).json({Error: 'Error creating league'});
    }
};

// Doc: Reads an optional positive-integer query param. Returns undefined when absent, null when invalid.
const readPositiveInt = (value: unknown): number | undefined | null => {
    if (value === undefined || value === '') return undefined;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const n = Number(value);
    return n >= 1 ? n : null;
};

// Doc: Searches leagues with a spot left that the caller isn't already in, one page at a time.
// Doc: Query: q (name contains, case-insensitive), franchise, season, page (default 1),
// Doc: pageSize (default 20, max 50). 400 on a bad param. Returns AvailableLeaguesPage, with no emails.
export const getAvailableLeagues = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    const { q, franchise } = req.query;
    const season = readPositiveInt(req.query.season);
    const pageParam = readPositiveInt(req.query.page);
    const pageSizeParam = readPositiveInt(req.query.pageSize);

    if (season === null || pageParam === null || pageSizeParam === null
        || (q !== undefined && typeof q !== 'string') || (franchise !== undefined && typeof franchise !== 'string')) {
        logger.error('League.Controller.ts: getAvailableLeagues() - invalid query', { query: req.query });
        return res.status(400).json({ Error: 'q and franchise must be text; season, page and pageSize must be positive whole numbers' });
    }
    const page = pageParam ?? 1;
    const pageSize = pageSizeParam ?? leagueService.AVAILABLE_LEAGUES_DEFAULT_PAGE_SIZE;
    if (pageSize > leagueService.AVAILABLE_LEAGUES_MAX_PAGE_SIZE) {
        logger.error('League.Controller.ts: getAvailableLeagues() - pageSize too large', { pageSize });
        return res.status(400).json({ Error: `pageSize can be at most ${leagueService.AVAILABLE_LEAGUES_MAX_PAGE_SIZE}` });
    }

    try {
        const result = await leagueService.searchAvailableLeagues({
            email,
            q: q?.trim() || undefined,
            franchise: franchise?.trim() || undefined,
            season,
            page,
            pageSize,
        });
        logger.debug('League.Controller.ts: getAvailableLeagues() - returning page', { total: result.total, page, pageSize });
        return res.status(200).json(result);
    } catch (error) {
        logger.error('League.Controller.ts: getAvailableLeagues() - unexpected error', { error });
        return res.status(500).json({ Error: 'Unable to load available leagues' });
    }
};

// Doc: Fetches all leagues the caller is in whose franchise/season combo is INACTIVE in ActiveSeasons.
// Doc: The caller comes from the JWT; an `email` query param is ignored.
// Doc: Route: GET /league/inactiveUserLeagues
export const getInactiveLeaguesByUser = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    try {
        const response = await leagueService.getInactiveLeaguesByUser(email);
        return res.status(200).json(response);
    } catch (error) {
        logger.error('League.Controller.ts: error in getInactiveLeaguesByUser(): ', { error });
        res.status(500).json({ Error: `Error completing getInactiveLeaguesByUser for ${email}` });
    }
};
