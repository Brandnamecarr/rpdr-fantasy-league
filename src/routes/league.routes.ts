// Doc: Route definitions for league management endpoints. All routes are protected by JWT authentication.
// Doc: Base path: /league (or similar, depending on app.ts configuration)
import { Router } from "express";
import { protect } from "../util/credentials/TokenManager";
import * as leagueController from "../controllers/league.controller";

const router = Router();

// Doc: Middleware to protect all routes in this router with JWT authentication
router.use(protect);

// Doc: GET /league/getAllLeagues - Retrieves all leagues in the database
router.get("/getAllLeagues", leagueController.getAllLeagues);
// Doc: GET /league/allUserLeagues - Retrieves all of the caller's leagues (an email query param is ignored)
router.get("/allUserLeagues", leagueController.getLeaguesByUser);
// Doc: GET /league/inactiveUserLeagues - Retrieves the caller's leagues that belong to INACTIVE seasons (an email query param is ignored)
router.get("/inactiveUserLeagues", leagueController.getInactiveLeaguesByUser);
// Doc: GET /league/getAvailableLeagues?q=&franchise=&season=&page=1&pageSize=20 - One page of leagues with a spot left that the caller isn't in; returns {leagues, total, page, pageSize}, no emails
router.get("/getAvailableLeagues", leagueController.getAvailableLeagues);

// Doc: POST /league/getLeague - Retrieves a specific league (body: {leagueName, franchise, season})
router.post("/getLeague", leagueController.getLeague);
// Doc: POST /league/createLeague - Creates a league owned by the caller (body: {leagueName, users, maxPlayers, maxQueensPerTeam, teamName, franchise, season, queens, queenSelectionMode? ('OPEN' | 'MANUAL', default OPEN, locked after creation)}). maxQueensPerTeam is the exact pick per team (per bracket in a bracket season); an OPEN create must send exactly that many queens. Any `owner` is ignored
router.post("/createLeague", leagueController.createLeague);


export default router;