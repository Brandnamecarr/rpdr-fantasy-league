// Doc: Route definitions for user management endpoints. Auth and create routes are public; other routes require JWT authentication.
// Doc: Base path: /users (or similar, depending on app.ts configuration)
import { Router } from "express";
import { protect, requireAdmin, requireOwnerOrAdminKey } from "../util/credentials/TokenManager";
import * as userController from "../controllers/user.controller";

const router = Router();

// Doc: POST /users/auth - Authenticates a user (body: {email, password}). Sets the rpdr_session httpOnly cookie; returns the JWT in the body only when the X-RPDR-Client header is absent (iOS, scripts) - Public route
router.post("/auth", userController.authenticateUser);
// Doc: POST /users/create - Creates a new user account (body: {email, password}). Sets the cookie and returns the token like /auth - Public route
router.post("/create", userController.createUser);
// Doc: POST /users/logout - Clears the httpOnly session cookie - Public route
router.post("/logout", userController.logout);

// Doc: GET /users/getAll - Retrieves all users (protected route)
router.get("/getAll", protect, requireAdmin, userController.getUsers);
// Doc: POST /users/updatePassword - Updates the caller's password (body: {oldPassword, newPassword}; any email is ignored) - Protected route
router.post("/updatePassword", protect, userController.updatePassword);
// Doc: GET /users/getUserRecord - Retrieves the caller's complete record with leagues and rosters (protected route; any email query is ignored)
router.get('/getUserRecord', protect, userController.getUserRecord);
// Doc: GET /users/getAllEmails - Retrieves all user email addresses (protected route)
router.get('/getAllEmails', protect, requireAdmin, userController.getAllEmails);
// Doc: PATCH /users/displayName - Updates the authenticated user's display name (body: {displayName: string}) - Protected route
router.patch('/displayName', protect, userController.updateDisplayName);
// Doc: POST /users/setAdmin - Grants or revokes admin (body: {email: string, isAdmin: boolean}) - the admin key, the admin
// Doc: session cookie, or an ADMIN_EMAIL owner's JWT (#112). Granted admins get 403. Revoking an owner returns 400.
router.post('/setAdmin', requireOwnerOrAdminKey, userController.setAdmin);

export default router;