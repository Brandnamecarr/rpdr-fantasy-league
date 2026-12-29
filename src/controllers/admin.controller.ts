import { Request, Response } from 'express';
import { seasonWhere } from '../util/relations/resolve';
import * as bcrypt from 'bcrypt';
import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import * as leagueOpsService from '../services/leagueOps.service';
import * as leagueService from '../services/league.service';
import * as logService from '../services/log.service';
import * as workflowService from '../services/workflow.service';
import * as adminService from '../services/admin.service';
import { generateToken, findAdminAccount, NO_ADMIN_ACCOUNT_ERROR, generateAdminSessionToken, isValidAdminKey } from '../util/credentials/TokenManager';
import { ADMIN_SESSION_COOKIE, ADMIN_SESSION_MAX_AGE_MS, authCookieOptions } from '../util/credentials/authCookies';
import { normalizeEmail } from '../util/email/normalizeEmail';
import { readLeagueKey, LEAGUE_KEY_REQUIRED } from '../util/league/leagueKey';
import { RestoreDatabaseBody, RestoreFromBackupBody } from '../types/api-types';

// Doc: Parses a date query param — matches the convention in activeSeasons.controller.ts (accepts MM-DD-YYYY).
const parseDateField = (value?: string): Date | undefined => {
    if (!value) return undefined;
    const [month, day, year] = value.split('-').map(Number);
    if (!month || !day || !year) return undefined;
    return new Date(year, month - 1, day);
};

// Doc: Returns all users (id, email, displayName, createdAt) — passwords excluded.
// Doc: Route: GET /admin/users
export const getAllUsers = async (_req: Request, res: Response) => {
    try {
        const users = await prisma.user.findMany({
            select: { id: true, email: true, displayName: true, createdAt: true, isAdmin: true },
            orderBy: { email: 'asc' },
        });
        return res.status(200).json(users);
    } catch (error) {
        logger.error('Admin.Controller.ts: getAllUsers() - failed', { error });
        return res.status(500).json({ Error: 'Failed to fetch users' });
    }
};

// Doc: Force-resets a user's password to the supplied plaintext (bcrypt-hashed before storage).
// Doc: Body: { email: string, newPassword: string }
// Doc: Route: POST /admin/resetPassword
export const resetUserPassword = async (req: Request, res: Response) => {
    const { email: rawEmail, newPassword } = req.body;
    const email = typeof rawEmail === 'string' ? normalizeEmail(rawEmail) : '';
    if (!email || !newPassword) {
        return res.status(400).json({ Error: 'email and newPassword are required' });
    }
    try {
        const user = await prisma.user.findUnique({ where: { email } });
        if (!user) return res.status(404).json({ Error: `User ${email} not found` });

        const hashed = await bcrypt.hash(newPassword, 10);
        await prisma.user.update({ where: { email }, data: { password: hashed } });

        logger.info('Admin.Controller.ts: resetUserPassword() - password reset', { email });
        return res.status(200).json({ message: `Password reset for ${email}` });
    } catch (error) {
        logger.error('Admin.Controller.ts: resetUserPassword() - failed', { error });
        return res.status(500).json({ Error: 'Failed to reset password' });
    }
};

// Doc: Mints a short-lived user JWT for the account the admin key acts as (findAdminAccount: the first
// Doc: ADMIN_EMAIL owner with an account, or else the first granted admin, #112), so scripts holding only the
// Doc: admin key can call JWT-protected (`protect`) routes. Access to this endpoint is itself gated by
// Doc: protectAdmin, so no password check is needed here: the admin key already proved who's asking.
// Doc: Route: GET /admin/getJwt
export const getAdminJwt = async (_req: Request, res: Response) => {
    try {
        const admin = await findAdminAccount();
        if (!admin) {
            logger.error('Admin.Controller.ts: getAdminJwt() - no admin account found');
            return res.status(404).json({ Error: NO_ADMIN_ACCOUNT_ERROR });
        }
        const token = generateToken({ id: admin.id, email: admin.email });
        return res.status(200).json({ token });
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminJwt() - failed', { error });
        return res.status(500).json({ Error: 'Failed to mint admin JWT' });
    }
};

// Doc: Exchanges the admin key for a short-lived admin session cookie (#27), so the web admin panel
// Doc: never keeps the key. Body: { key: string }. Returns 200 { expiresAt } or 401 on a wrong key.
// Doc: Route: POST /admin/session (public; the key in the body is the credential)
export const startAdminSession = (req: Request, res: Response) => {
    const key = (req.body ?? {}).key;
    if (!isValidAdminKey(key)) {
        logger.error('Admin.Controller.ts: startAdminSession() - invalid admin key', { ip: req.ip });
        return res.status(401).json({ Error: 'Invalid admin key' });
    }
    res.cookie(ADMIN_SESSION_COOKIE, generateAdminSessionToken(), authCookieOptions(ADMIN_SESSION_MAX_AGE_MS));
    logger.info('Admin.Controller.ts: startAdminSession() - admin session started', { ip: req.ip });
    return res.status(200).json({ expiresAt: Date.now() + ADMIN_SESSION_MAX_AGE_MS });
};

// Doc: Clears the admin session cookie. Route: POST /admin/endSession (public; it only clears the caller's cookie)
export const endAdminSession = (_req: Request, res: Response) => {
    res.clearCookie(ADMIN_SESSION_COOKIE, authCookieOptions());
    return res.status(200).json({ status: 'Admin session ended' });
};

// Doc: Deletes a league with its rosters and join requests, in any season. Owners have their own route,
// Doc: POST /leagueOps/deleteLeague, limited to UPCOMING and ACTIVE seasons (#163); this one is called
// Doc: directly by whoever holds the admin key (no admin-panel UI).
// Doc: Body: { leagueName, franchise, season } (#116: names are unique per franchise and season)
// Doc: Route: POST /admin/deleteLeague
export const deleteLeague = async (req: Request, res: Response) => {
    const key = readLeagueKey(req.body);
    if (!key) {
        return res.status(400).json({ Error: LEAGUE_KEY_REQUIRED });
    }
    const { leagueName } = key;
    try {
        const result = await leagueService.deleteLeague(key.leagueName, key.franchise, key.season);
        if (!result) {
            return res.status(404).json({ Error: `League '${leagueName}' not found` });
        }
        logger.info('Admin.Controller.ts: deleteLeague() - league deleted', { leagueName, deletedRosters: result.deletedRosters });
        return res.status(200).json({ message: `League '${leagueName}' deleted`, deletedRosters: result.deletedRosters, deletedJoinRequests: result.deletedJoinRequests });
    } catch (error) {
        logger.error('Admin.Controller.ts: deleteLeague() - failed', { error, leagueName });
        return res.status(500).json({ Error: 'Failed to delete league' });
    }
};

// Doc: Admin-keyed weekly update — same logic as the leagueOps weeklyUpdate but protected by admin key instead of JWT.
// Doc: Body: { franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName? }
// Doc: Route: POST /admin/weeklyUpdate
export const adminWeeklyUpdate = async (req: Request, res: Response) => {
    const { franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName } = req.body;

    if (!franchise || !season || !episode) {
        return res.status(400).json({ Error: 'franchise, season, and episode are required' });
    }

    logger.info('Admin.Controller.ts: adminWeeklyUpdate() - request received', { franchise, season, episode, bracketName });

    try {
        const resp = await leagueOpsService.weeklyUpdate(
            franchise, Number(season), Number(episode),
            maxiWinner ?? [], isSnatchGame ?? false, miniWinner ?? [],
            topQueens ?? [], safeQueens ?? [], bottomQueens ?? [],
            lipSyncWinner ?? [], eliminated ?? [], bracketName
        );
        if (!resp) return res.status(404).json({ Error: 'weeklyUpdate returned no response' });
        logger.info('Admin.Controller.ts: adminWeeklyUpdate() - complete', { franchise, season, episode });
        return res.status(201).json(resp);
    } catch (error) {
        if (error instanceof leagueOpsService.AlreadyAppliedError) {
            return res.status(409).json({ Error: error.message });
        }
        if (error instanceof Error && error.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: 'Every queen must be from this franchise and season' });
        }
        logger.error('Admin.Controller.ts: adminWeeklyUpdate() - failed', { error });
        return res.status(500).json({ Error: 'Error processing weekly update' });
    }
};

// Doc: Rescores an episode that was scored wrongly, from corrected results (#148). Same body as weeklyUpdate.
// Doc: Body: { franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName? }
// Doc: 200 with the changed rosters; 404 if the episode was never scored; 409 if it was scored before rescoring existed.
// Doc: Routes: POST /admin/rescoreEpisode (protectAdmin, the web admin panel) and POST /leagueOps/rescoreEpisode (requireAdmin).
export const rescoreEpisode = async (req: Request, res: Response) => {
    const { franchise, season, episode, maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated, bracketName } = req.body ?? {};

    if (!franchise || !Number(season) || !Number(episode)) {
        return res.status(400).json({ Error: 'franchise, season, and episode are required' });
    }
    const lists = { maxiWinner, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated };
    for (const [name, value] of Object.entries(lists)) {
        if (value !== undefined && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) {
            return res.status(400).json({ Error: `${name} must be a list of queen names` });
        }
    }

    logger.info('Admin.Controller.ts: rescoreEpisode() - request received', { franchise, season, episode, bracketName });
    try {
        const rosters = await leagueOpsService.rescoreEpisode(String(franchise), Number(season), Number(episode), {
            maxiWinner: maxiWinner ?? [], isSnatchGame: isSnatchGame === true, miniWinner: miniWinner ?? [],
            topQueens: topQueens ?? [], safeQueens: safeQueens ?? [], bottomQueens: bottomQueens ?? [],
            lipSyncWinner: lipSyncWinner ?? [], eliminated: eliminated ?? [], bracketName,
        });
        return res.status(200).json({ updatedRosters: rosters.length, rosters });
    } catch (error) {
        if (error instanceof leagueOpsService.EpisodeNotScoredError) {
            return res.status(404).json({ Error: error.message });
        }
        if (error instanceof leagueOpsService.RescoreUnavailableError) {
            return res.status(409).json({ Error: error.message });
        }
        if (error instanceof Error && error.message === 'UNKNOWN_QUEEN') {
            return res.status(400).json({ Error: 'Every queen must be from this franchise and season' });
        }
        logger.error('Admin.Controller.ts: rescoreEpisode() - failed', { error });
        return res.status(500).json({ Error: 'Error rescoring episode' });
    }
};

// Doc: Returns active seasons for the admin panel season selector.
// Doc: Route: GET /admin/activeSeasons
export const getAdminActiveSeasons = async (_req: Request, res: Response) => {
    try {
        const seasons = await prisma.activeSeasons.findMany({
            where: { activityStatus: 'ACTIVE' },
            orderBy: [{ franchise: 'asc' }, { season: 'asc' }],
        });
        return res.status(200).json(seasons);
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminActiveSeasons() - failed', { error });
        return res.status(500).json({ Error: 'Failed to fetch active seasons' });
    }
};

// Doc: Returns brackets for a franchise/season to filter queen suggestions in the admin form.
// Doc: Query: ?franchise=&season=
// Doc: Route: GET /admin/brackets
export const getAdminBrackets = async (req: Request, res: Response) => {
    const { franchise, season } = req.query;
    if (!franchise || !season) {
        return res.status(400).json({ Error: 'franchise and season are required' });
    }
    try {
        const brackets = await prisma.bracket.findMany({
            where: seasonWhere(String(franchise), Number(season)),
            select: { bracketName: true, queens: { select: { name: true }, orderBy: { queenId: 'asc' } } },
            orderBy: { bracketName: 'asc' },
        });
        return res.status(200).json(brackets.map(b => ({ bracketName: b.bracketName, queens: b.queens.map(q => q.name) })));
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminBrackets() - failed', { error });
        return res.status(500).json({ Error: 'Failed to fetch brackets' });
    }
};

// Doc: Returns queens for a franchise/season to populate the admin weekly update form.
// Doc: Query: ?franchise=&season=
// Doc: Route: GET /admin/queens
export const getAdminQueens = async (req: Request, res: Response) => {
    const { franchise, season } = req.query;
    if (!franchise || !season) {
        return res.status(400).json({ Error: 'franchise and season are required' });
    }
    try {
        const queens = await prisma.queen.findMany({
            where: seasonWhere(String(franchise), Number(season)),
            select: { name: true, status: true },
            orderBy: { name: 'asc' },
        });
        return res.status(200).json(queens);
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminQueens() - failed', { error });
        return res.status(500).json({ Error: 'Failed to fetch queens' });
    }
};

// Doc: Returns the list of table names the admin database viewer can select from (its dropdown options).
// Doc: Route: GET /admin/tables  (protected by protectAdmin)
export const getAdminTableNames = async (_req: Request, res: Response) => {
    try {
        return res.status(200).json(adminService.listTableNames());
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminTableNames() - failed', { error });
        return res.status(500).json({ Error: 'Failed to list tables' });
    }
};

// Doc: Returns every record of one table, via that table's fetchAll() in the admin.service registry.
// Doc: Route: GET /admin/tables/:table  (protected by protectAdmin)
export const getAdminTableRecords = async (req: Request, res: Response) => {
    const { table } = req.params;
    try {
        const records = await adminService.fetchTableRecords(table);
        if (!records) {
            return res.status(404).json({ Error: `Unknown table '${table}'` });
        }
        return res.status(200).json({ table, count: records.length, records });
    } catch (error) {
        logger.error('Admin.Controller.ts: getAdminTableRecords() - failed', { error, table });
        return res.status(500).json({ Error: 'Failed to fetch table records' });
    }
};

// Doc: Queries every table in the database and returns the full dump as a JSON object.
// Doc: User password hashes are omitted from the dump.
// Doc: Route: GET /admin/dump  (protected by protectAdmin)
export const dumpDatabase = async (_req: Request, res: Response) => {
    logger.info('Admin.Controller.ts: dumpDatabase() - starting full database dump');

    try {
        const dump = await adminService.buildDatabaseDump();

        logger.info('Admin.Controller.ts: dumpDatabase() - dump complete', { tableCount: Object.keys(dump.tables).length });
        res.status(200).json(dump);

    } catch (error) {
        logger.error('Admin.Controller.ts: dumpDatabase() - failed', { error });
        res.status(500).json({ Error: 'Failed to dump database' });
    }
};

// Doc: Wipes all tables and restores from a dump payload matching the shape returned by dumpDatabase.
// Doc: Users are restored with a placeholder password ('RESTORE_PLACEHOLDER') since hashes are not included in dumps.
// Doc: Auto-increment sequences are reset after inserts so new records get correct IDs.
// Doc: Route: POST /admin/dump  (protected by protectAdmin)
export const restoreDatabase = async (req: Request<unknown, unknown, Partial<RestoreDatabaseBody>>, res: Response) => {
    logger.info('Admin.Controller.ts: restoreDatabase() - starting full database restore');

    const { tables } = req.body ?? {};
    if (!tables) {
        return res.status(400).json({ Error: 'Invalid dump format: missing tables object' });
    }

    try {
        await adminService.restoreDatabaseFromDump(tables);
        res.status(200).json({ message: 'Database restored successfully' });
    } catch (error) {
        logger.error('Admin.Controller.ts: restoreDatabase() - failed', { error });
        res.status(500).json({ Error: 'Failed to restore database' });
    }
};

// Doc: Restores the database from a JSON dump previously uploaded to S3 by the DatabaseBackup
// Doc: workflow, instead of requiring the dump to be POSTed directly. With no `date` in the body,
// Doc: restores the single most recent backup; with `date` (e.g. "2026-08-31"), restores the latest
// Doc: backup whose <date-time> folder name starts with it.
// Doc: Body: { date?: string }
// Doc: Route: POST /admin/restoreFromBackup  (protected by protectAdmin)
export const restoreDatabaseFromBackup = async (req: Request<unknown, unknown, RestoreFromBackupBody>, res: Response) => {
    const { date } = req.body ?? {};
    logger.info('Admin.Controller.ts: restoreDatabaseFromBackup() - starting restore from S3 backup', { date: date ?? 'latest' });

    try {
        const result = await adminService.restoreDatabaseFromBackup(date);
        if (!result) {
            const message = date ? `No database backup found matching '${date}'` : 'No database backups found';
            logger.error('Admin.Controller.ts: restoreDatabaseFromBackup() - no matching backup', { date });
            return res.status(404).json({ Error: message });
        }

        logger.info('Admin.Controller.ts: restoreDatabaseFromBackup() - restore complete', result);
        return res.status(200).json({
            message: 'Database restored from backup successfully',
            key: result.key,
            backupTimestamp: result.backupTimestamp,
        });
    } catch (error) {
        logger.error('Admin.Controller.ts: restoreDatabaseFromBackup() - failed', { error });
        return res.status(500).json({ Error: 'Failed to restore database from backup' });
    }
};

// Doc: Lists the <date-time> folder names of every database backup in S3 (newest last), so the admin
// Doc: panel can populate a "which backup?" dropdown for the Database Restore workflow.
// Doc: Route: GET /admin/backups  (protected by protectAdmin)
export const getBackupTimestamps = async (_req: Request, res: Response) => {
    try {
        const timestamps = await adminService.listBackupTimestamps();
        return res.status(200).json(timestamps);
    } catch (error) {
        logger.error('Admin.Controller.ts: getBackupTimestamps() - failed', { error });
        return res.status(500).json({ Error: 'Failed to list database backups' });
    }
};

// Doc: Tallies all season finale survey responses for a franchise+season and applies point awards to all rosters.
// Doc: Body: { franchise: string, season: number }
// Doc: Route: POST /admin/computeSeasonFinale  (protected by protectAdmin)
export const computeSeasonFinale = async (req: Request, res: Response) => {
    const { franchise, season } = req.body;

    if (!franchise || !season) {
        logger.error('Admin.Controller.ts: computeSeasonFinale() - missing franchise or season');
        return res.status(400).json({ Error: 'franchise and season are required' });
    }

    logger.info('Admin.Controller.ts: computeSeasonFinale() - request received', { franchise, season });

    try {
        const results = await leagueOpsService.computeSeasonFinale(franchise, Number(season));
        if (!results) {
            logger.error('Admin.Controller.ts: computeSeasonFinale() - no responses or rosters found', { franchise, season });
            return res.status(404).json({ Error: 'No season finale responses found for this franchise/season' });
        }
        logger.info('Admin.Controller.ts: computeSeasonFinale() - points applied', { updatedRosters: results.length, franchise, season });
        return res.status(200).json({ updatedRosters: results.length, rosters: results });
    } catch (error) {
        if (error instanceof leagueOpsService.AlreadyAppliedError) {
            return res.status(409).json({ Error: error.message });
        }
        logger.error('Admin.Controller.ts: computeSeasonFinale() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error computing season finale results' });
    }
};

// Doc: Applies end-of-season league point awards (winner, runner-up) directly to rosters, bypassing the fan survey tally.
// Doc: Every other ACTIVE queen for that franchise/season is treated as eliminated (status + point penalty).
// Doc: Callers are expected to have already validated winner/runnerUp against the queens list (see /queens/getQueensByFranSeas),
// Doc: same convention as adminWeeklyUpdate — this route does not re-validate queen names or statuses.
// Doc: Body: { franchise: string, season: number, episode: number, winner: string[], runnerUp: string[], thirdPlace?: string[], fourthPlace?: string[] }
// Doc: Route: POST /admin/endOfSeasonUpdate  (protected by protectAdmin)
export const endOfSeasonUpdate = async (req: Request, res: Response) => {
    const { franchise, season, episode, winner, runnerUp, thirdPlace, fourthPlace } = req.body;

    if (!franchise || !season || !episode) {
        logger.error('Admin.Controller.ts: endOfSeasonUpdate() - missing franchise, season, or episode');
        return res.status(400).json({ Error: 'franchise, season, and episode are required' });
    }

    logger.info('Admin.Controller.ts: endOfSeasonUpdate() - request received', { franchise, season, episode, winner, runnerUp, thirdPlace, fourthPlace });

    try {
        const results = await leagueOpsService.endOfSeasonUpdate(
            franchise, Number(season), Number(episode),
            winner ?? [], runnerUp ?? [], thirdPlace ?? [], fourthPlace ?? []
        );
        if (!results) {
            logger.error('Admin.Controller.ts: endOfSeasonUpdate() - no rosters found', { franchise, season });
            return res.status(404).json({ Error: 'No rosters found for this franchise/season' });
        }
        logger.info('Admin.Controller.ts: endOfSeasonUpdate() - points applied', { updatedRosters: results.length, franchise, season, episode });
        return res.status(200).json({ updatedRosters: results.length, rosters: results });
    } catch (error) {
        logger.error('Admin.Controller.ts: endOfSeasonUpdate() - unexpected error', { error });
        return res.status(500).json({ Error: 'Error applying end of season update' });
    }
};

// Doc: Close season (#122): scores the finale poll (if not already scored), archives the season's leagues, rosters
// Doc: and fan surveys, and sets it INACTIVE, all in one transaction. Irreversible. The second end-of-season step:
// Doc: refused with 409 until POST /admin/endOfSeasonUpdate has run for the season, and once the season is INACTIVE.
// Doc: Body: { franchise: string, season: number }
// Doc: 200 { finale: 'scored' | 'already_scored' | 'no_responses' | 'no_rosters', archivedLeagues, archivedRosters, archivedSurveys, archivedSurveyResponses }
// Doc: Route: POST /admin/closeSeason  (protected by protectAdmin)
export const closeSeason = async (req: Request, res: Response) => {
    const { franchise, season } = req.body ?? {};
    if (!franchise || !Number(season)) {
        return res.status(400).json({ Error: 'franchise and season are required' });
    }
    logger.info('Admin.Controller.ts: closeSeason() - request received', { franchise, season });
    try {
        const result = await leagueOpsService.closeSeason(String(franchise), Number(season));
        return res.status(200).json(result);
    } catch (error) {
        if (error instanceof leagueOpsService.CloseSeasonError) {
            return res.status(error.status).json({ Error: error.message });
        }
        logger.error('Admin.Controller.ts: closeSeason() - failed, nothing was archived', { error, franchise, season });
        return res.status(500).json({ Error: 'Error closing season; nothing was archived' });
    }
};

// Doc: Lists every registered workflow: { id, name, stepNames, requiresInput, inputFields }[] (#127).
// Doc: The admin panel's Workflows tab builds its list from this instead of a hardcoded copy.
// Doc: Route: GET /admin/workflows  (protected by protectAdmin)
export const listWorkflows = (_req: Request, res: Response) => {
    return res.status(200).json(workflowService.listWorkflows());
};

// Doc: Starts a workflow's steps executing in the background and returns an execution id the
// Doc: client polls via getWorkflowStatus. The workflow itself runs fire-and-forget — a failing
// Doc: step never crashes this request or the server (see workflow.service.ts).
// Doc: Body: { workflowId: string, input?: object } — `input` is only needed by workflows that require it
// Doc: (e.g. LookFinder's franchise/season/episode); it's passed through untouched to every step's run().
// Doc: Route: POST /admin/workflows/execute  (protected by protectAdmin)
export const executeWorkflow = async (req: Request, res: Response) => {
    const { workflowId, input } = req.body;
    if (!workflowId) {
        return res.status(400).json({ Error: 'workflowId is required' });
    }
    try {
        const executionId = await workflowService.startWorkflowExecution(workflowId, input);
        if (!executionId) {
            return res.status(404).json({ Error: 'Workflow not found' });
        }
        logger.info('Admin.Controller.ts: executeWorkflow() - workflow started', { workflowId, executionId });
        return res.status(201).json({ executionId });
    } catch (error) {
        logger.error('Admin.Controller.ts: executeWorkflow() - failed', { error, workflowId });
        return res.status(500).json({ Error: 'Failed to start workflow' });
    }
};

// Doc: Returns the current status of a workflow execution from the WorkflowExecution table (#123), polled by the
// Doc: admin panel's execution modal. Works on any server instance. 404s if the execution never existed or
// Doc: was pruned (after EXECUTION_RETENTION_DAYS).
// Doc: Route: GET /admin/workflows/status/:executionId  (protected by protectAdmin)
export const getWorkflowStatus = async (req: Request, res: Response) => {
    const { executionId } = req.params;
    try {
        const state = await workflowService.getExecutionStatus(executionId);
        if (!state) {
            return res.status(404).json({ Error: 'Execution not found' });
        }
        return res.status(200).json(state);
    } catch (error) {
        logger.error('Admin.Controller.ts: getWorkflowStatus() - failed', { error, executionId });
        return res.status(500).json({ Error: 'Failed to fetch workflow status' });
    }
};

// Doc: Returns paginated, filterable log entries from logs/app.log for the admin log viewer.
// Doc: Query: ?level=&startDate=&endDate=&search=&page=&pageSize= (all optional; page defaults to 1, pageSize defaults to 100, max 500)
// Doc: Route: GET /admin/logs  (protected by protectAdmin)
export const getLogs = async (req: Request, res: Response) => {
    const { level, startDate, endDate, search } = req.query;

    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 100));

    try {
        const result = logService.getLogEntries({
            level: level ? String(level) : undefined,
            startDate: parseDateField(startDate ? String(startDate) : undefined),
            endDate: parseDateField(endDate ? String(endDate) : undefined),
            search: search ? String(search) : undefined,
            page,
            pageSize,
        });

        return res.status(200).json({ entries: result.entries, total: result.total, page, pageSize });
    } catch (error) {
        logger.error('Admin.Controller.ts: getLogs() - failed', { error });
        return res.status(500).json({ Error: 'Failed to fetch logs' });
    }
};
