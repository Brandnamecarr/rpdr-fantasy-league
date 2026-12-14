import { Router } from 'express';
import { protectAdmin } from '../util/credentials/TokenManager';
import * as adminController from '../controllers/admin.controller';

const router = Router();

// Admin session (web admin panel, #27): exchange the key for a 30-minute httpOnly cookie, or end it
router.post('/session',            adminController.startAdminSession);
router.post('/endSession',         adminController.endAdminSession);

// Database operations
router.get('/dump',                protectAdmin, adminController.dumpDatabase);
router.post('/dump',               protectAdmin, adminController.restoreDatabase);
router.post('/restoreFromBackup',  protectAdmin, adminController.restoreDatabaseFromBackup);

// End of season, in order (#122): 1. endOfSeasonUpdate after the finale airs; 2. closeSeason once the finale poll closes
router.post('/endOfSeasonUpdate',   protectAdmin, adminController.endOfSeasonUpdate);
router.post('/closeSeason',         protectAdmin, adminController.closeSeason);
// Scores the finale poll on its own; closeSeason does this too, and each scores it at most once
router.post('/computeSeasonFinale', protectAdmin, adminController.computeSeasonFinale);

// Weekly update (admin-keyed)
router.post('/weeklyUpdate',       protectAdmin, adminController.adminWeeklyUpdate);
// Rescore an episode that was scored wrongly (#148)
router.post('/rescoreEpisode',     protectAdmin, adminController.rescoreEpisode);

// User management
router.get('/users',               protectAdmin, adminController.getAllUsers);
router.post('/resetPassword',      protectAdmin, adminController.resetUserPassword);

// League management
router.post('/deleteLeague',       protectAdmin, adminController.deleteLeague);

// Mints a short-lived user JWT (seeded admin account) for calling JWT-protected routes from the admin panel
router.get('/getJwt',              protectAdmin, adminController.getAdminJwt);

// Data lookups for admin forms
router.get('/activeSeasons',       protectAdmin, adminController.getAdminActiveSeasons);
router.get('/queens',              protectAdmin, adminController.getAdminQueens);
router.get('/brackets',            protectAdmin, adminController.getAdminBrackets);
router.get('/backups',             protectAdmin, adminController.getBackupTimestamps);

// Log viewer
router.get('/logs',                protectAdmin, adminController.getLogs);

// Database viewer
router.get('/tables',              protectAdmin, adminController.getAdminTableNames);
router.get('/tables/:table',       protectAdmin, adminController.getAdminTableRecords);

// Workflows
router.get('/workflows',                     protectAdmin, adminController.listWorkflows);
router.post('/workflows/execute',            protectAdmin, adminController.executeWorkflow);
router.get('/workflows/status/:executionId', protectAdmin, adminController.getWorkflowStatus);

export default router;
