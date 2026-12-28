// Doc: Route definitions for league operations endpoints (roster management, weekly updates). All routes are protected by JWT authentication.
// Doc: Base path: /leagueOps (or similar, depending on app.ts configuration)
import { Router } from "express";
import { protect, requireAdmin } from "../util/credentials/TokenManager";
import * as leagueOpsController from '../controllers/leagueOps.controller';
import * as pointAdjustmentController from '../controllers/pointAdjustment.controller';
import { rescoreEpisode } from '../controllers/admin.controller';

const router = Router();
// Doc: Middleware to protect all routes in this router with JWT authentication
router.use(protect);

// Doc: GET /leagueOps/getAllRosters - Admin only: retrieves all rosters in the database; 403 for non-admins (#169)
router.get("/getAllRosters", requireAdmin, leagueOpsController.getAllRosters);
// Doc: GET /leagueOps/getRostersByFranchiseAndSeason?franchise=US&season=16 - Retrieves rosters by franchise and season for the Leaderboard: no username (email), displayName instead (#169)
router.get("/getRostersByFranchiseAndSeason", leagueOpsController.getRostersByFranchiseAndSeason);
// Doc: GET /leagueOps/getEpisodeHistory?franchise=&season= - Returns all EpisodeResult records for a franchise/season
router.get("/getEpisodeHistory", leagueOpsController.getEpisodeHistory);
// Doc: GET /leagueOps/getTalliedFanSurveyResults?franchise=&season= - Returns tallied fan survey results per episode
router.get("/getTalliedFanSurveyResults", leagueOpsController.getTalliedFanSurveyResults);

// Doc: POST /leagueOps/weeklyUpdate - Processes weekly episode results and updates points; 409 if the episode is already scored (body: {franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, linSyncWinner, eliminated})
router.post("/weeklyUpdate", requireAdmin, leagueOpsController.weeklyUpdate);
// Doc: POST /leagueOps/rescoreEpisode - Admin only: replaces an already-scored episode's results and points (same body as weeklyUpdate). 404 if never scored, 409 if scored before #148 (#148)
router.post("/rescoreEpisode", requireAdmin, rescoreEpisode);
// Doc: POST /leagueOps/weeklySurvey - Processes weekly survey results (body: {franchise, season, episode, toots, boots, iconicQueens, cringeQueens, queenOfTheWeek, bracketName?}). 409 if that episode's survey was already applied.
router.post("/weeklySurvey", requireAdmin, leagueOpsController.weeklySurvey);
// Doc: POST /leagueOps/addUserToLeague - Adds the caller to an existing league (body: {teamName, leagueName, queens, franchise, season}; any username is ignored); OPEN leagues need exactly maxQueensPerTeam queens (per bracket in a bracket season), Manual leagues need queens absent or []
router.post('/addUserToLeague', leagueOpsController.addUserToLeague);
// Doc: POST /leagueOps/removeUserFromLeague - League owner only: removes a member and deletes their roster (body: {email, leagueName, franchise, season})
router.post('/removeUserFromLeague', leagueOpsController.removeUserFromLeague);
// Doc: POST /leagueOps/deleteLeague - League owner only, season UPCOMING or ACTIVE: deletes the league with its rosters and join requests (body: {leagueName, franchise, season}) (#163)
router.post('/deleteLeague', leagueOpsController.deleteLeague);
// Doc: PUT /leagueOps/assignQueens - League owner only, Manual leagues: replaces a member's queens and keeps their points (body: {leagueName, franchise, season, username, queens})
router.put('/assignQueens', leagueOpsController.assignQueens);
// Doc: POST /leagueOps/createPointAdjustment - Owner only: adds or removes points for queens in one league (body: {leagueId, reason, queens, points}) (#173)
router.post('/createPointAdjustment', pointAdjustmentController.createPointAdjustment);
// Doc: POST /leagueOps/undoPointAdjustment - Owner only: takes back exactly what an adjustment applied (body: {adjustmentId}) (#173)
router.post('/undoPointAdjustment', pointAdjustmentController.undoPointAdjustment);
// Doc: GET /leagueOps/getPointAdjustments?leagueId= - Members only: the league's adjustments, newest first, archived leagues included (#173)
router.get('/getPointAdjustments', pointAdjustmentController.getPointAdjustments);
// Doc: POST /leagueOps/getAllLeagueRosters - Members only (owner, member or admin): all rosters for a league, live or archived, each with displayName (body: {leagueName, franchise, season}); 403 otherwise, 404 unknown league (#169)
router.post("/getAllLeagueRosters", leagueOpsController.getAllRostersByLeague);
// Doc: POST /leagueOps/increaseLeagueSize - Owner only: sets the maxPlayers cap, up or down but not below the member count (#158) (body: {leagueName, franchise, season, newMaxPlayers})
router.post("/increaseLeagueSize", leagueOpsController.increaseLeagueSize);
// Doc: GET /leagueOps/getOpenSurveys - Returns currently-open surveys for the authenticated user's franchise/seasons
router.get("/getOpenSurveys", leagueOpsController.getOpenSurveys);
// Doc: GET /leagueOps/getAllSurveys - Returns all surveys (open + closed) for the authenticated user's franchise/seasons
router.get("/getAllSurveys", leagueOpsController.getAllSurveys);
// Doc: GET /leagueOps/getSurveyLooks?franchise=&season=&episode= - Returns the S3 runway looks for one episode ([{name, imageKey, imageUrl}])
router.get("/getSurveyLooks", leagueOpsController.getSurveyLooks);
// Doc: POST /leagueOps/openFanSurvey - Opens (or updates) a survey window (body: {franchise, season, episode, startDate?, endDate?, runwayTheme?})
router.post("/openFanSurvey", requireAdmin, leagueOpsController.openFanSurvey);
// Doc: POST /leagueOps/submitFanSurvey - Store one fan survey response per user per episode (body: {franchise, season, episode, queenOfTheWeek, bottomOfTheWeek, lipSyncWinner, bestDressed, worstDressed, iconicMoment?, cringeMoment?})
router.post("/submitFanSurvey", leagueOpsController.submitFanSurvey);
// Doc: POST /leagueOps/computeFanSurvey - Tally votes and apply point adjustments after the Fri-Thu window closes (body: {franchise, season, episode})
router.post("/computeFanSurvey", requireAdmin, leagueOpsController.computeFanSurvey);
// Doc: POST /leagueOps/submitSeasonFinale - Store one season finale survey response per user per season
router.post("/submitSeasonFinale", leagueOpsController.submitSeasonFinale);

// Doc: POST /leagueOps/requestToJoinLeague - Creates a PENDING request to join a league and notifies the owner (body: {leagueName, franchise, season, teamName, queens}); queens must be absent or [] for a Manual league
router.post("/requestToJoinLeague", leagueOpsController.requestToJoinLeague);
// Doc: POST /leagueOps/approveJoinRequest - Approves a pending join request; owner-only (body: {requestId})
router.post("/approveJoinRequest", leagueOpsController.approveJoinRequest);
// Doc: POST /leagueOps/denyJoinRequest - Denies a pending join request; owner-only (body: {requestId})
router.post("/denyJoinRequest", leagueOpsController.denyJoinRequest);
// Doc: POST /leagueOps/getPendingJoinRequests - Returns all PENDING join requests for leagues owned by the authenticated user (body: {})
router.post("/getPendingJoinRequests", leagueOpsController.getPendingJoinRequests);

export default router;