// Doc: Route definitions for league management endpoints. All routes are protected by JWT authentication.
// Doc: Base path: /league (or similar, depending on app.ts configuration)
import { Router } from "express";
import { protect, requireAdmin } from "../util/credentials/TokenManager";
import * as leagueController from "../controllers/league.controller";
import * as inviteController from "../controllers/invite.controller";

const router = Router();

// Doc: Middleware to protect all routes in this router with JWT authentication
router.use(protect);

// Doc: GET /league/getAllLeagues - Admin only: retrieves all leagues in the database; 403 for non-admins (#169)
router.get("/getAllLeagues", requireAdmin, leagueController.getAllLeagues);
// Doc: GET /league/isLeagueNameTaken?franchise=&season=&leagueName= - Returns { taken: boolean } and no other league data; 400 without all three (#169)
router.get("/isLeagueNameTaken", leagueController.isLeagueNameTaken);
// Doc: GET /league/allUserLeagues - Retrieves all of the caller's leagues (an email query param is ignored)
router.get("/allUserLeagues", leagueController.getLeaguesByUser);
// Doc: GET /league/inactiveUserLeagues - Retrieves the caller's leagues that belong to INACTIVE seasons (an email query param is ignored)
router.get("/inactiveUserLeagues", leagueController.getInactiveLeaguesByUser);
// Doc: GET /league/getAvailableLeagues?q=&franchise=&season=&page=1&pageSize=20 - One page of leagues with a spot left that the caller isn't in; returns {leagues, total, page, pageSize}, no emails
router.get("/getAvailableLeagues", leagueController.getAvailableLeagues);

// Doc: POST /league/getLeague - Members only (owner, member or admin): retrieves a specific league (body: {leagueName, franchise, season}); 403 otherwise, 404 unknown (#169)
router.post("/getLeague", leagueController.getLeague);
// Doc: POST /league/createLeague - Creates a league owned by the caller (body: {leagueName, users, maxPlayers, maxQueensPerTeam, teamName, franchise, season, queens, queenSelectionMode? ('OPEN' | 'MANUAL', default OPEN, locked after creation)}). maxQueensPerTeam is the exact pick per team (per bracket in a bracket season); an OPEN create must send exactly that many queens. Any `owner` is ignored
router.post("/createLeague", leagueController.createLeague);

// Doc: POST /league/inviteLink - Owner only: returns the league's invite code, creating it on first use (body: {leagueId}) (#172)
router.post("/inviteLink", inviteController.getInviteLink);
// Doc: POST /league/resetInviteLink - Owner only: replaces the invite code, so the old link stops working (body: {leagueId}) (#172)
router.post("/resetInviteLink", inviteController.resetInviteLink);
// Doc: GET /league/getInvitedLeague?code= - The league an invite opens, without emails; 404 invalid code, 409 full, season over or already a member (#172)
router.get("/getInvitedLeague", inviteController.getInvitedLeague);
// Doc: POST /league/joinByInvite - Joins the caller at once, without owner approval (body: {code, teamName, queens?}) (#172)
router.post("/joinByInvite", inviteController.joinByInvite);

export default router;