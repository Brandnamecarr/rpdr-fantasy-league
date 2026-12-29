import { Request, Response } from "express";
import * as leagueOpsService from '../services/leagueOps.service';
import { computeSurveyNow } from '../services/surveyJob.service';
import { getSurveyLooks as listSurveyLooks } from '../services/surveyLooks.service';
import logger from "../util/logger/LoggerImpl";
import * as leagueService from '../services/league.service';
// SUBSCRIPTION-SHELVED: see #159
// import { isOverFreeLeagueLimit } from '../services/subscription.service';
import { getSeasonRecord, getSurveyWindow } from '../services/activeSeasons.service';
import {
    AuthRequest,
    WeeklyUpdateBody, WeeklySurveyBody, AddUserToLeagueBody, RemoveUserFromLeagueBody,
    GetRostersByLeagueBody, DeleteLeagueBody, OpenFanSurveyBody, SubmitFanSurveyBody, ComputeFanSurveyBody,
    SubmitSeasonFinaleBody, IncreaseLeagueSizeBody, RequestToJoinLeagueBody, JoinRequestIdBody,
    AssignQueensBody,
} from '../types/api-types';
import { CaughtError } from '../types/domain-types';
import { readLeagueKey, LEAGUE_KEY_REQUIRED, isUniqueViolation } from '../util/league/leagueKey';

import { League } from '../util/relations/views';

// Doc: The 400 for a queen name that isn't a queen of the season (#117: results, votes and picks are foreign keys).
const UNKNOWN_QUEEN_MESSAGE = "Every queen must be from this franchise and season";

// Doc: Processes weekly episode results and updates point totals for all affected rosters.
// Doc: Body: {franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName?}
export const weeklyUpdate = async (req: Request<unknown, unknown, WeeklyUpdateBody>, res: Response) => {
    const {franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName} = req.body;
    logger.info('LeagueOps.Controller.ts: weeklyUpdate() - request received', {franchise, season, episode, maxiWinner, isSnatchGame, eliminated, bracketName});

    try {
        const resp = await leagueOpsService.weeklyUpdate(franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName);
        if(!resp) {
            logger.error('LeagueOps.Controller.ts: Error in weeklyUpdate(), unable to update points');
            return res.status(404).json({Error: 'Error performing weeklyUpdate operations'});
        }
        logger.info('LeagueOps.Controller.ts: successfully updated point totals, returning 201');
        return res.status(201).json(resp);
    } catch (error) {
        if (error instanceof leagueOpsService.AlreadyAppliedError) {
            return res.status(409).json({ Error: error.message });
        }
        if (error instanceof Error && error.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        }
        logger.error('LeagueOps.Controller.ts: error in weeklyUpdate(): ', {error});
        return res.status(500).json({Error: 'Error processing weekly update'});
    }
};

// Doc: Processes weekly survey results including toots, boots, iconic/cringe queens, and queen of the week.
// Doc: Body: {franchise, season, episode, toots, boots, iconicQueens, cringeQueens, queenOfTheWeek, bracketName?}
// Doc: Returns 400 without franchise, season or episode, and 409 if this episode's survey was already applied (#147).
// Doc: Route: POST /leagueOps/weeklySurvey
export const weeklySurvey = async (req: Request<unknown, unknown, WeeklySurveyBody>, res: Response) => {
    const {franchise, season, episode, toots, boots, iconicQueens, cringeQueens, queenOfTheWeek, bracketName} = req.body;
    logger.info('LeagueOps.Controller.ts: weeklySurvey() - request received', {franchise, season, episode, tootCount: toots?.length, bootCount: boots?.length, queenOfTheWeek, bracketName});

    const episodeNumber = Number(episode);
    if (!franchise || !season || !Number.isInteger(episodeNumber) || episodeNumber < 1) {
        logger.error('LeagueOps.Controller.ts: weeklySurvey() - missing franchise, season or episode');
        return res.status(400).json({ Error: 'franchise, season and episode are required' });
    }

    try {
        let resp = await leagueOpsService.weeklySurvey(franchise, Number(season), episodeNumber, toots, boots, iconicQueens, cringeQueens, queenOfTheWeek, bracketName);
        if(!resp) {
            logger.error('LeagueOps.Controller.ts: got back null from weeklySurvey, returning 404');
            return res.status(404).json({Error: "Error with weeklySurvey"});
        }
        logger.info('LeagueOps.Controller.ts: successfully performed weeklySurvey update, returning 201');
        return res.status(201).json(resp);
    } catch (error) {
        if (error instanceof leagueOpsService.AlreadyAppliedError) {
            return res.status(409).json({ Error: error.message });
        }
        logger.error('LeagueOps.Controller.ts: Error with Weekly Survey', {error});
        return res.status(500).json({Error: 'Error processing weekly survey'});
    }
};

// Doc: Adds the caller (from the JWT) to an existing league with their team name and selected queens.
// Doc: Body: {teamName, leagueName, queens, franchise, season}. A `username` field is ignored (#105).
// Doc: Route: POST /leagueOps/addUserToLeague
export const addUserToLeague = async (req: AuthRequest<AddUserToLeagueBody>, res: Response) => {
    const {teamName, leagueName, queens, franchise, season} = req.body;
    const username = req.user!.email;
    logger.debug('LeagueOps.Controller.ts: addUserToLeague() called with: ', {username, teamName, leagueName, franchise, season});
    const key = readLeagueKey(req.body);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    try {
        const result = await leagueService.getLeague(key.leagueName, key.franchise, key.season);
        if(!result) {
            return res.status(404).json({
                "Error": "League not found in database"
            });
        }
        let league: League = result;
        logger.debug('LeagueOps.Controller.ts: Found league: ', {leagueName: league.leagueName});

        // SUBSCRIPTION-SHELVED: see #159
        // // Doc: Free-tier users may only be in (own or join) one league total. Paying members
        // // Doc: (hasActiveMembership) are exempt. See subscription.service.ts's isOverFreeLeagueLimit().
        // if (await isOverFreeLeagueLimit(username)) {
        //     logger.error('LeagueOps.Controller.ts: addUserToLeague() - user is over the free-tier league limit', {username, leagueName});
        //     return res.status(403).json({ Error: 'FREE_TIER_LEAGUE_LIMIT' });
        // }

        // Enforce the league's queen rules: bracket rules for OPEN, no queens for MANUAL
        const bracketError = await leagueOpsService.validateRegistrationQueens(league, queens);
        if (bracketError) {
            logger.error('LeagueOps.Controller.ts: addUserToLeague() - queen validation failed', {bracketError});
            return res.status(400).json({ Error: bracketError });
        }

        const resp = await leagueOpsService.addUserToLeague(username, teamName, league, queens ?? [], league.franchise, league.season);
        if(!resp) {
            return res.status(400).json({Error: `Error adding ${username} to ${leagueName}`});
        }
        res.status(201).json(resp);
    } catch(error) {
        if (isUniqueViolation(error)) {
            return res.status(409).json({ Error: 'You already have a team in this league' });
        }
        if (error instanceof Error && error.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        }
        logger.error('LeagueOps.Controller.ts: error in addUserToLeague(): ', {error});
        res.status(500).json({Error: 'User unable to add to league'});
    }
};

// Doc: Removes a member from a league and deletes their roster. Only the league owner may call it; the
// Doc: caller comes from the JWT, and `email` in the body is the member to remove.
// Doc: Body: {email, leagueName, franchise, season}
// Doc: Route: POST /leagueOps/removeUserFromLeague
// Doc: Returns: 200 {email, deletedRosters}; 400 missing fields or owner removing themselves; 403 not the owner; 404 league not found or user not a member
export const removeUserFromLeague = async (req: AuthRequest<RemoveUserFromLeagueBody>, res: Response) => {
    const {email, leagueName, franchise, season} = req.body;
    const requestingEmail = req.user!.email;
    logger.info('LeagueOps.Controller.ts: removeUserFromLeague() - request received', {email, leagueName, franchise, season, requestingEmail});
    const key = readLeagueKey(req.body);
    if (!email || !key) {
        return res.status(400).json({Error: 'email, leagueName, franchise and season are required'});
    }
    try {
        const league = await leagueService.getLeague(key.leagueName, key.franchise, key.season);
        if(!league) {
            logger.error('LeagueOps.Controller.ts: removeUserFromLeague() - league not found', {leagueName, franchise, season});
            return res.status(404).json({Error: 'League not found in database'});
        }
        const resp = await leagueOpsService.removeUserFromLeague(email, league, requestingEmail);
        logger.info('LeagueOps.Controller.ts: removeUserFromLeague() - completed successfully', {email, leagueName});
        return res.status(200).json(resp);
    } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (code === 'NOT_OWNER') return res.status(403).json({Error: 'Only the league owner can remove members'});
        if (code === 'CANNOT_REMOVE_OWNER') return res.status(400).json({Error: 'The league owner cannot be removed from their own league'});
        if (code === 'NOT_A_MEMBER') return res.status(404).json({Error: `${email} is not a member of ${leagueName}`});
        logger.error('LeagueOps.Controller.ts: removeUserFromLeague() - unexpected error', {email, leagueName, error});
        return res.status(500).json({Error: 'Unable to remove user from league'});
    }
};

// Doc: Deletes a league for its owner (#163), with every roster and join request in it. The caller comes from the JWT.
// Doc: Body: {leagueName, franchise, season}
// Doc: Route: POST /leagueOps/deleteLeague
// Doc: Returns: 200 {deletedRosters, deletedJoinRequests}; 400 missing fields; 403 not the owner; 404 league not found;
// Doc: 409 the season isn't UPCOMING or ACTIVE
export const deleteLeague = async (req: AuthRequest<DeleteLeagueBody>, res: Response) => {
    const key = readLeagueKey(req.body);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    const requestingEmail = req.user!.email;
    try {
        const result = await leagueOpsService.deleteLeagueAsOwner(requestingEmail, key);
        logger.info('LeagueOps.Controller.ts: deleteLeague() - league deleted by owner', {...key, ...result});
        return res.status(200).json(result);
    } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (code === 'LEAGUE_NOT_FOUND') return res.status(404).json({ Error: 'League not found' });
        if (code === 'NOT_OWNER') return res.status(403).json({ Error: 'Only the league owner can delete the league' });
        if (code === 'SEASON_NOT_OPEN') return res.status(409).json({ Error: 'A league can only be deleted while its season is upcoming or active' });
        logger.error('LeagueOps.Controller.ts: deleteLeague() - unexpected error', {...key, error});
        return res.status(500).json({ Error: 'Unable to delete league' });
    }
};

// Doc: Replaces a member's queens in a Manual league. Only the league owner may call it; the caller comes from the JWT.
// Doc: Body: {leagueName, franchise, season, username, queens} — queens is the full new list of distinct names ([] clears the roster)
// Doc: Route: PUT /leagueOps/assignQueens
// Doc: Returns: 200 updated Roster; 400 bad body, OPEN league or unknown queen; 403 not the owner; 404 league or roster not found; 409 a queen is on another team
export const assignQueens = async (req: AuthRequest<AssignQueensBody>, res: Response) => {
    const { leagueName, username, queens } = (req.body ?? {}) as Partial<AssignQueensBody>;
    const requestingEmail = req.user!.email;
    logger.info('LeagueOps.Controller.ts: assignQueens() - request received', {leagueName, username, requestingEmail});

    const key = readLeagueKey(req.body);
    const validBody = key !== null
        && typeof username === 'string' && username.trim() !== ''
        && Array.isArray(queens)
        && queens.every(q => typeof q === 'string' && q.trim() !== '')
        && new Set(queens).size === queens.length;
    if (!validBody || !key || !username || !queens) {
        return res.status(400).json({ Error: 'leagueName, franchise, season, username and queens (a list of distinct queen names) are required' });
    }

    try {
        const roster = await leagueOpsService.assignQueens(requestingEmail, key, username, queens);
        logger.info('LeagueOps.Controller.ts: assignQueens() - completed successfully', {leagueName, username, queenCount: queens.length});
        return res.status(200).json(roster);
    } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (code === 'LEAGUE_NOT_FOUND') return res.status(404).json({ Error: 'League not found' });
        if (code === 'NOT_OWNER') return res.status(403).json({ Error: 'Only the league owner can assign queens' });
        if (code === 'NOT_MANUAL_LEAGUE') return res.status(400).json({ Error: 'Queens can only be assigned in a Manual league' });
        if (code === 'UNKNOWN_QUEEN') return res.status(400).json({ Error: "Every queen must be from this league's franchise and season" });
        if (code === 'ROSTER_NOT_FOUND') return res.status(404).json({ Error: `${username} has no team in ${leagueName}` });
        if (code === 'QUEEN_TAKEN') return res.status(409).json({ Error: 'A queen in this list is already on another team in this league' });
        logger.error('LeagueOps.Controller.ts: assignQueens() - unexpected error', {leagueName, username, error});
        return res.status(500).json({ Error: 'Unable to assign queens' });
    }
};

// Doc: Retrieves all team rosters for a specific league, live or archived, for its owner, a member or an admin only (#169).
// Doc: Body: {leagueName, franchise, season} (#116: the same name can exist in another season). 400 without all three.
// Doc: Returns: 200 RosterWithDisplayName[] (each roster has displayName; [] for a league with no rosters);
// Doc: 403 for anyone but the owner, a member or an admin; 404 for an unknown league
// Doc: Route: POST /leagueOps/getAllLeagueRosters
export const getAllRostersByLeague = async (req: AuthRequest<GetRostersByLeagueBody>, res: Response) => {
    const key = readLeagueKey(req.body);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    const { leagueName } = key;
    logger.debug('LeagueOps.Controller.ts: Finding roster for league: ', {...key});
    try {
        const result = await leagueOpsService.getAllRostersByLeague(req.user!.email, key);
        if(!result) {
            logger.debug(`LeagueOps.Controller.ts: League not found: ${leagueName}`);
            return res.status(404).json({Error: 'League not found'});
        }
        logger.debug('LeagueOps.Controller.ts: Returning rosters for league', {leagueName, count: result.length});
        res.status(200).json(result);
    } catch(error) {
        if ((error as CaughtError)?.message === 'NOT_A_MEMBER') {
            return res.status(403).json({ Error: "Only the league's members can see its rosters" });
        }
        logger.error('LeagueOps.Controller.ts: error in getAllRostersByLeague: ', {error});
        res.status(500).json({Error: 'Error fetching rosters for league'});
    }
};

// Doc: Retrieves all rosters from the database (for internal/testing purposes).
// Doc: Args: req (Request) - Express request object, res (Response) - Express response object
// Doc: Route: Likely GET /league-ops/rosters
export const getAllRosters = async (req: Request, res: Response) => {
    logger.debug('LeagueOps.Controller.ts: getAllRosters() - request received');
    try {
        let response = await leagueOpsService.getAllRosters();
        if(!response) {
            logger.error('LeagueOps.Controller.ts: getAllRosters() - no rosters returned from service');
            return res.status(404).json({Error: 'No rosters found in database'});
        }
        logger.debug('LeagueOps.Controller.ts: getAllRosters() - returning all rosters', {count: response.length});
        res.status(200).json(response);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getAllRosters() - unexpected error', {error});
        res.status(500).json({Error: 'Error fetching all rosters'});
    }
};

// Doc: Retrieves all rosters of a franchise and season for the cross-league Leaderboard.
// Doc: Args: req (Request) - query parameters franchise (string) and season (number)
// Doc: Returns: 200 LeaderboardRoster[] - no emails (no username); displayName instead (#169)
// Doc: Route: GET /leagueOps/getRostersByFranchiseAndSeason?franchise=US&season=16
export const getRostersByFranchiseAndSeason = async (req: Request, res: Response) => {
    const franchise = req.query.franchise as string || undefined;
    const seasonParam = req.query.season;

    const season: number = Number(seasonParam) || -1;

    if(!franchise || season === -1) {
        logger.error(`LeagueOps.Controller.ts: Invalid params ${franchise} or ${seasonParam} in getRosterByFranchiseAndSeason`);
        return res.status(404).json({Error: `Invalid params ${franchise} or ${seasonParam} in getRosterByFranchiseAndSeason`});
    }
    
    try {
        const rosters = await leagueOpsService.getLeaderboardRosters(franchise, season);
        logger.debug(`LeagueOps.Controller.ts: got rosters matching franchise and season from table`);
        res.status(200).json(rosters);
    } catch(error) {
        logger.error(`LeagueOps.Controller.ts: Error getting rosters by franchise and season`, {error});
        res.status(500).json({Error: 'Error getting rosters by franchise and season'});
    }
};

// Doc: Stores an individual fan survey response for a specific episode.
// Doc: Body: {franchise, season, episode, queenOfTheWeek, bottomOfTheWeek, lipSyncWinner, bestDressed, worstDressed, iconicMoment?, cringeMoment?}
// Doc: Opens (or updates) a fan survey window for a franchise/season/episode. Called by the tools after copying episode images.
// Doc: Body: {franchise, season, episode, startDate?, endDate?, runwayTheme?} — startDate defaults to now, endDate defaults to 7 days from now.
// Doc: Route: POST /leagueOps/openFanSurvey
export const openFanSurvey = async (req: Request<unknown, unknown, OpenFanSurveyBody>, res: Response) => {
    const { franchise, season, episode, startDate, endDate, runwayTheme } = req.body;

    if (!franchise || !season || !episode) {
        logger.error('LeagueOps.Controller.ts: openFanSurvey() - missing required fields');
        return res.status(400).json({ Error: 'franchise, season, and episode are required' });
    }

    const start = startDate ? new Date(startDate) : new Date();
    const end   = endDate   ? new Date(endDate)   : new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);

    const theme = typeof runwayTheme === 'string' && runwayTheme.trim() ? runwayTheme.trim() : undefined;
    logger.info('LeagueOps.Controller.ts: openFanSurvey() - request received', { franchise, season, episode, start, end, runwayTheme: theme });

    try {
        const survey = await leagueOpsService.openFanSurvey(franchise, Number(season), Number(episode), start, end, theme);
        return res.status(200).json(survey);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: openFanSurvey() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error opening fan survey' });
    }
};

// Doc: Returns all currently-open fan surveys for which the requesting user has a roster (i.e., is participating).
// Doc: Each record includes a hasVoted flag.
// Doc: Route: GET /leagueOps/getOpenSurveys
export const getOpenSurveys = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;

    logger.info('LeagueOps.Controller.ts: getOpenSurveys() - request received', { email });

    try {
        const surveys = await leagueOpsService.getOpenSurveysForUser(email);
        return res.status(200).json(surveys);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getOpenSurveys() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error fetching open surveys' });
    }
};

// Doc: Returns all surveys (open + closed) for the authenticated user's franchise/seasons.
// Doc: Route: GET /leagueOps/getAllSurveys
export const getAllSurveys = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    logger.info('LeagueOps.Controller.ts: getAllSurveys() - request received', { email });
    try {
        const surveys = await leagueOpsService.getAllSurveysForUser(email);
        return res.status(200).json(surveys);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getAllSurveys() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error fetching surveys' });
    }
};

// Doc: Route: POST /leagueOps/submitFanSurvey
export const submitFanSurvey = async (req: AuthRequest<SubmitFanSurveyBody>, res: Response) => {
    const { franchise, season, episode, queenOfTheWeek, bottomOfTheWeek, lipSyncWinner, bestDressed, worstDressed, iconicMoment, cringeMoment } = req.body;
    const submittedBy = req.user!.email;

    if (!franchise || !season || !episode || !queenOfTheWeek || !bottomOfTheWeek || !lipSyncWinner || !bestDressed || !worstDressed) {
        logger.error('LeagueOps.Controller.ts: submitFanSurvey() - missing required fields');
        return res.status(400).json({ Error: 'All survey fields are required' });
    }

    logger.info('LeagueOps.Controller.ts: submitFanSurvey() - request received', { franchise, season, episode, submittedBy });

    try {
        const resp = await leagueOpsService.submitFanSurvey(
            franchise, Number(season), Number(episode), submittedBy,
            queenOfTheWeek, bottomOfTheWeek, lipSyncWinner, bestDressed, worstDressed,
            iconicMoment || null, cringeMoment || null
        );
        logger.info('LeagueOps.Controller.ts: submitFanSurvey() - response stored successfully');
        return res.status(201).json(resp);
    } catch (error) {
        const err = error as CaughtError;
        if (err?.message === 'SURVEY_NOT_FOUND') {
            return res.status(404).json({ Error: 'No survey is open for this episode' });
        }
        if (err?.message === 'SURVEY_CLOSED') {
            return res.status(403).json({ Error: 'The survey window for this episode is closed' });
        }
        if (err?.message === 'NOT_ELIGIBLE') {
            return res.status(403).json({ Error: 'You are not participating in a league for this franchise and season' });
        }
        if (err?.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        }
        if (err?.code === 'P2002') {
            logger.error('LeagueOps.Controller.ts: submitFanSurvey() - duplicate submission', { submittedBy, franchise, season, episode });
            return res.status(409).json({ Error: 'You have already submitted a survey for this episode' });
        }
        logger.error('LeagueOps.Controller.ts: submitFanSurvey() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error submitting fan survey' });
    }
};

// Doc: Tallies fan survey votes for an episode and applies point adjustments to all rosters.
// Doc: Body: {franchise, season, episode} — should only be called after the Friday-Thursday window closes.
// Doc: Runs through the survey's scoring job (#111), so the run shows in the Workflows tab; 409 while the job is running.
// Doc: Route: POST /leagueOps/computeFanSurvey
export const computeFanSurvey = async (req: Request<unknown, unknown, ComputeFanSurveyBody>, res: Response) => {
    const { franchise, season, episode, bracketName } = req.body;

    if (!franchise || !season || !episode) {
        logger.error('LeagueOps.Controller.ts: computeFanSurvey() - missing required fields');
        return res.status(400).json({ Error: 'franchise, season, and episode are required' });
    }

    logger.info('LeagueOps.Controller.ts: computeFanSurvey() - request received', { franchise, season, episode, bracketName });

    try {
        const resp = await computeSurveyNow(franchise, Number(season), Number(episode), bracketName);
        switch (resp.status) {
            case 'already_computed':
                logger.info('LeagueOps.Controller.ts: computeFanSurvey() - survey already computed', { franchise, season, episode });
                return res.status(200).json({ message: 'Survey results already computed for this episode' });
            case 'no_responses':
            case 'no_rosters':
            case 'bracket_not_found':
                logger.error('LeagueOps.Controller.ts: computeFanSurvey() - nothing to compute', { status: resp.status });
                return res.status(404).json({ Error: 'No survey responses found for this episode' });
            case 'computed':
                logger.info('LeagueOps.Controller.ts: computeFanSurvey() - points applied successfully', { updatedRosters: resp.rosters.length });
                return res.status(201).json({ updatedRosters: resp.rosters.length, rosters: resp.rosters });
        }
    } catch (error) {
        if (error instanceof Error && error.message === 'JOB_RUNNING') {
            return res.status(409).json({ Error: 'This survey is being scored right now. Try again in a minute.' });
        }
        logger.error('LeagueOps.Controller.ts: computeFanSurvey() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error computing fan survey results' });
    }
};

// Doc: Stores one season finale survey response per user per season.
// Doc: Body: {franchise, season, winner, runnerUp, missCongeniality, bestDressed, fanFavorite, tradeOfTheSeason, mostImproved, snatcGameMvp}
// Doc: Route: POST /leagueOps/submitSeasonFinale
export const submitSeasonFinale = async (req: AuthRequest<SubmitSeasonFinaleBody>, res: Response) => {
    const { franchise, season, winner, runnerUp, missCongeniality, bestDressed, fanFavorite, tradeOfTheSeason, mostImproved } = req.body;
    const submittedBy = req.user!.email;

    if (!franchise || !season || !winner || !runnerUp || !missCongeniality || !bestDressed || !fanFavorite || !tradeOfTheSeason || !mostImproved) {
        logger.error('LeagueOps.Controller.ts: submitSeasonFinale() - missing required fields');
        return res.status(400).json({ Error: 'All survey fields are required' });
    }

    logger.info('LeagueOps.Controller.ts: submitSeasonFinale() - request received', { franchise, season, submittedBy });

    try {
        const seasonRecord = await getSeasonRecord(franchise, Number(season));
        const window = getSurveyWindow(seasonRecord?.endDate);
        if (window) {
            const now = new Date();
            if (now < window.opensAt || now > window.closesAt) {
                logger.error('LeagueOps.Controller.ts: submitSeasonFinale() - outside survey window', { franchise, season, now, window });
                return res.status(403).json({ Error: 'The Season Finale Survey is not currently open for this season' });
            }
        }

        const resp = await leagueOpsService.submitSeasonFinale(
            franchise, Number(season), submittedBy,
            winner, runnerUp, missCongeniality,
            bestDressed, fanFavorite, tradeOfTheSeason,
            mostImproved
        );
        logger.info('LeagueOps.Controller.ts: submitSeasonFinale() - response stored successfully');
        return res.status(201).json(resp);
    } catch (error) {
        if ((error as CaughtError)?.code === 'P2002') {
            logger.error('LeagueOps.Controller.ts: submitSeasonFinale() - duplicate submission', { submittedBy, franchise, season });
            return res.status(409).json({ Error: 'You have already submitted a finale survey for this season' });
        }
        const code = error instanceof Error ? error.message : '';
        if (code === 'UNKNOWN_QUEEN') return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        if (code === 'SEASON_NOT_FOUND') return res.status(404).json({ Error: `There is no ${franchise} season ${season}` });
        logger.error('LeagueOps.Controller.ts: submitSeasonFinale() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error submitting season finale survey' });
    }
};

// Doc: Returns all EpisodeResult records for a franchise/season, ordered by episode.
// Doc: Query: ?franchise=&season=
export const getEpisodeHistory = async (req: Request, res: Response) => {
    const { franchise, season } = req.query;
    if (!franchise || !season) {
        return res.status(400).json({ Error: 'franchise and season are required' });
    }
    try {
        const results = await leagueOpsService.getEpisodeHistory(String(franchise), Number(season));
        return res.status(200).json(results);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getEpisodeHistory() - error', { error });
        return res.status(500).json({ Error: 'Error fetching episode history' });
    }
};

// Doc: Returns backend-tallied fan survey results per episode (plurality winner per category).
// Doc: Query: ?franchise=&season=
export const getTalliedFanSurveyResults = async (req: Request, res: Response) => {
    const { franchise, season } = req.query;
    if (!franchise || !season) {
        return res.status(400).json({ Error: 'franchise and season are required' });
    }
    try {
        const results = await leagueOpsService.getTalliedFanSurveyResults(String(franchise), Number(season));
        return res.status(200).json(results);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getTalliedFanSurveyResults() - error', { error });
        return res.status(500).json({ Error: 'Error fetching fan survey results' });
    }
};

// Doc: Returns the runway looks uploaded to S3 for one episode, one per queen ([] if none yet).
// Doc: Query: ?franchise=&season=&episode=
export const getSurveyLooks = async (req: Request, res: Response) => {
    const franchise = typeof req.query.franchise === 'string' ? req.query.franchise : '';
    const season = Number(req.query.season);
    const episode = Number(req.query.episode);
    if (!franchise || !Number.isInteger(season) || !Number.isInteger(episode) || season < 1 || episode < 1) {
        return res.status(400).json({ Error: 'franchise, season and episode are required' });
    }
    try {
        const looks = await listSurveyLooks(franchise, season, episode);
        return res.status(200).json(looks);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getSurveyLooks() - error', { franchise, season, episode, error });
        return res.status(500).json({ Error: 'Error fetching survey looks' });
    }
};

// Doc: Requests to join an existing league — no longer grants membership immediately. Creates a
// Doc: PENDING LeagueJoinRequest and notifies the league owner, who must approve/deny it.
// Doc: Args: req (AuthRequest<RequestToJoinLeagueBody>) - body {leagueName, franchise, season, teamName, queens}, requestingEmail from the JWT
// Doc: Route: POST /leagueOps/requestToJoinLeague
export const requestToJoinLeague = async (req: AuthRequest<RequestToJoinLeagueBody>, res: Response) => {
    const { leagueName, franchise, season, teamName, queens } = req.body;
    const requestingEmail = req.user!.email;
    logger.info('LeagueOps.Controller.ts: requestToJoinLeague() - request received', { leagueName, franchise, season, requestingEmail });
    const key = readLeagueKey(req.body);
    if (!key) return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });

    try {
        const league = await leagueService.getLeague(key.leagueName, key.franchise, key.season);
        if (!league) {
            logger.error('LeagueOps.Controller.ts: requestToJoinLeague() - league not found', { leagueName, franchise, season });
            return res.status(404).json({ Error: 'League not found in database' });
        }

        // Enforce the league's queen rules: bracket rules for OPEN, no queens for MANUAL
        const bracketError = await leagueOpsService.validateRegistrationQueens(league, queens);
        if (bracketError) {
            logger.error('LeagueOps.Controller.ts: requestToJoinLeague() - queen validation failed', { bracketError });
            return res.status(400).json({ Error: bracketError });
        }

        const result = await leagueOpsService.createJoinRequest(requestingEmail, teamName, queens, league, league.franchise, league.season);
        logger.info('LeagueOps.Controller.ts: requestToJoinLeague() - request created successfully', { requestId: result.id });
        return res.status(201).json(result);
    } catch (error) {
        const err = error as CaughtError;
        if (err?.message === 'ALREADY_MEMBER') {
            return res.status(409).json({ Error: 'You are already a member of this league' });
        }
        if (err?.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        }
        if (err?.message === 'LEAGUE_FULL') {
            return res.status(409).json({ Error: 'This league is full' });
        }
        // SUBSCRIPTION-SHELVED: see #159
        // if (err?.message === 'FREE_TIER_LEAGUE_LIMIT') {
        //     return res.status(403).json({ Error: 'FREE_TIER_LEAGUE_LIMIT' });
        // }
        if (err?.message === 'PENDING_REQUEST_EXISTS') {
            return res.status(409).json({ Error: 'You already have a pending request to join this league' });
        }
        logger.error('LeagueOps.Controller.ts: requestToJoinLeague() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error requesting to join league' });
    }
};

// Doc: Approves a pending join request. Only the league owner may call this.
// Doc: Args: req (AuthRequest<JoinRequestIdBody>) - body {requestId}, requestingEmail from the JWT
// Doc: Route: POST /leagueOps/approveJoinRequest
export const approveJoinRequest = async (req: AuthRequest<JoinRequestIdBody>, res: Response) => {
    const { requestId } = req.body;
    const requestingEmail = req.user!.email;
    logger.info('LeagueOps.Controller.ts: approveJoinRequest() - request received', { requestId, requestingEmail });

    try {
        const result = await leagueOpsService.approveJoinRequest(Number(requestId), requestingEmail);
        logger.info('LeagueOps.Controller.ts: approveJoinRequest() - approved successfully', { requestId });
        return res.status(200).json(result);
    } catch (error) {
        const err = error as CaughtError;
        if (err?.message === 'REQUEST_NOT_FOUND' || err?.message === 'LEAGUE_NOT_FOUND') {
            return res.status(404).json({ Error: 'Join request not found' });
        }
        if (err?.message === 'NOT_OWNER') {
            return res.status(403).json({ Error: 'Only the league owner can approve join requests' });
        }
        if (err?.message === 'REQUEST_NOT_PENDING') {
            return res.status(409).json({ Error: 'This request has already been resolved' });
        }
        if (isUniqueViolation(error)) {
            return res.status(409).json({ Error: 'The requester already has a team in this league' });
        }
        if (err?.message === 'INVALID_QUEENS') {
            return res.status(400).json({ Error: "This request's queens don't match the league's queen count, so it can't be approved" });
        }
        // SUBSCRIPTION-SHELVED: see #159
        // if (err?.message === 'FREE_TIER_LEAGUE_LIMIT') {
        //     return res.status(403).json({ Error: 'FREE_TIER_LEAGUE_LIMIT' });
        // }
        if (err?.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: UNKNOWN_QUEEN_MESSAGE });
        }
        if (err?.message === 'LEAGUE_FULL') {
            return res.status(409).json({ Error: 'This league is full' });
        }
        logger.error('LeagueOps.Controller.ts: approveJoinRequest() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error approving join request' });
    }
};

// Doc: Denies a pending join request. Only the league owner may call this. No membership side effects.
// Doc: Args: req (AuthRequest<JoinRequestIdBody>) - body {requestId}, requestingEmail from the JWT
// Doc: Route: POST /leagueOps/denyJoinRequest
export const denyJoinRequest = async (req: AuthRequest<JoinRequestIdBody>, res: Response) => {
    const { requestId } = req.body;
    const requestingEmail = req.user!.email;
    logger.info('LeagueOps.Controller.ts: denyJoinRequest() - request received', { requestId, requestingEmail });

    try {
        const result = await leagueOpsService.denyJoinRequest(Number(requestId), requestingEmail);
        logger.info('LeagueOps.Controller.ts: denyJoinRequest() - denied successfully', { requestId });
        return res.status(200).json(result);
    } catch (error) {
        const err = error as CaughtError;
        if (err?.message === 'REQUEST_NOT_FOUND' || err?.message === 'LEAGUE_NOT_FOUND') {
            return res.status(404).json({ Error: 'Join request not found' });
        }
        if (err?.message === 'NOT_OWNER') {
            return res.status(403).json({ Error: 'Only the league owner can deny join requests' });
        }
        if (err?.message === 'REQUEST_NOT_PENDING') {
            return res.status(409).json({ Error: 'This request has already been resolved' });
        }
        logger.error('LeagueOps.Controller.ts: denyJoinRequest() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error denying join request' });
    }
};

// Doc: Returns all PENDING join requests for leagues owned by the authenticated user.
// Doc: Args: req (AuthRequest) - body {} (owner inferred from JWT)
// Doc: Route: POST /leagueOps/getPendingJoinRequests
export const getPendingJoinRequests = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    logger.info('LeagueOps.Controller.ts: getPendingJoinRequests() - request received', { email });

    try {
        const requests = await leagueOpsService.getPendingJoinRequestsForOwner(email);
        return res.status(200).json(requests);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: getPendingJoinRequests() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error fetching pending join requests' });
    }
};

// Doc: Changes the maxPlayers cap for a league, up or down (#158). Only the league owner may call this.
// Doc: newMaxPlayers must be a whole number no lower than the current member count; the current max is accepted as is.
// Doc: The route keeps its increaseLeagueSize name because the iOS app calls it.
// Doc: Args: req (Request) - body containing {leagueName, franchise, season, newMaxPlayers}, res (Response)
// Doc: Route: POST /leagueOps/increaseLeagueSize
export const increaseLeagueSize = async (req: AuthRequest<IncreaseLeagueSizeBody>, res: Response) => {
    const { leagueName, franchise, season, newMaxPlayers } = req.body;
    const requestingEmail = req.user!.email;

    const key = readLeagueKey(req.body);
    if (!key || newMaxPlayers == null) {
        logger.error('LeagueOps.Controller.ts: increaseLeagueSize() - missing required fields');
        return res.status(400).json({ Error: 'leagueName, franchise, season, and newMaxPlayers are required' });
    }

    logger.info('LeagueOps.Controller.ts: increaseLeagueSize() - request received', { leagueName, newMaxPlayers, requestingEmail });

    try {
        const league = await leagueService.getLeague(key.leagueName, key.franchise, key.season);
        if (!league) {
            logger.error('LeagueOps.Controller.ts: increaseLeagueSize() - league not found', { leagueName, franchise, season });
            return res.status(404).json({ Error: 'League not found' });
        }
        if (league.owner !== requestingEmail) {
            logger.error('LeagueOps.Controller.ts: increaseLeagueSize() - requester is not the owner', { requestingEmail, owner: league.owner });
            return res.status(403).json({ Error: 'Only the league owner can change the league size' });
        }
        const requested = Number(newMaxPlayers);
        const memberCount = league.users.length;
        if (!Number.isInteger(requested) || requested < 1) {
            return res.status(400).json({ Error: 'New size must be a whole number of at least 1' });
        }
        if (requested < memberCount) {
            logger.error('LeagueOps.Controller.ts: increaseLeagueSize() - new size below the member count', { memberCount, requested });
            return res.status(400).json({ Error: `New size can't be lower than the ${memberCount} member${memberCount === 1 ? '' : 's'} already in the league` });
        }
        const result = await leagueOpsService.increaseLeagueSize(league.id, requested);
        logger.info('LeagueOps.Controller.ts: increaseLeagueSize() - updated successfully', { leagueName, newMaxPlayers });
        return res.status(200).json(result);
    } catch (error) {
        logger.error('LeagueOps.Controller.ts: increaseLeagueSize() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error changing league size' });
    }
};

