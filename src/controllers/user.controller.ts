import { Request, Response } from "express";
import * as userService from "../services/user.service";
import * as passwordManager from "../util/credentials/PasswordManager";
import * as tokenManager from '../util/credentials/TokenManager';
import { normalizeEmail } from '../util/email/normalizeEmail';
import * as notificationService from '../services/notification.service';
import logger from "../util/logger/LoggerImpl";
import { UserTokenPayload, CaughtError } from "../types/domain-types";
import { AuthRequest, UpdateDisplayNameBody } from "../types/api-types";
import { SESSION_COOKIE, SESSION_MAX_AGE_MS, authCookieOptions, hasClientHeader } from '../util/credentials/authCookies';

// Doc: Sets the httpOnly session cookie for a browser login (#27). The web client sends X-RPDR-Client and
// Doc: gets no token in the body, so no script on the page ever sees it. Other clients (iOS) keep the token.
const issueSession = (req: Request, res: Response, token: string): { token?: string } => {
    res.cookie(SESSION_COOKIE, token, authCookieOptions(SESSION_MAX_AGE_MS));
    return hasClientHeader(req) ? {} : { token };
};

// Doc: Retrieves all user records from the database.
// Doc: Args: req (Request) - Express request object, res (Response) - Express response object
// Doc: Route: Likely GET /users
export const getUsers = async (_req: Request, res: Response) => {
    const users = await userService.getUsers();
    if(!users) {
        logger.error(`User.Controller.ts: Error fetching users from database`);
        return res.status(404).json({Error: `Unable to get users from database`});
    }
    logger.debug(`User.Controller.ts -> returning ${users.length} user records`);
    res.json(users);
};

// Doc: Retrieves all user email addresses from the database.
// Doc: Args: req (Request) - Express request object, res (Response) - Express response object
// Doc: Route: Likely GET /users/emails
export const getAllEmails = async (_req: Request, res: Response) => {
    const emails = await userService.getAllEmails();
    if(emails) {
        logger.debug('User.Controller.ts: Got list of emails');
        res.status(200).json(emails);
    } else {
        logger.error(`User.Controller.ts -> error in getAllEmails: unable to get emails from database`);
        res.status(500).json({Error: 'No emails in database'});
    }
};

// Doc: Creates a new user account with hashed password and returns user data with JWT token.
// Doc: Args: req (Request) - Express request object with body containing {email: string, password: string}, res (Response) - Express response object
// Doc: Route: Likely POST /users/register or POST /users
export const createUser = async (req: Request, res: Response) => {
    const {email: rawEmail, password, displayName} = req.body;
    const email = typeof rawEmail === 'string' ? normalizeEmail(rawEmail) : undefined;
    logger.debug('User.Controller.ts: createUser() called with email: ', {email});
    if (!email) {
        return res.status(400).json({Error: "Missing required 'email' field"});
    }

    // handle the hashing of the password here //
    try {
        const hashedPassword = await passwordManager.hashPassword(password);
        if(hashedPassword === '' || !hashedPassword) {
            logger.error('User.Controller.ts: error hashing password');
            return res.status(404).json({Error: "Unable to hash password, not creating user"});
        }
        const user = await userService.createUser(email, hashedPassword, displayName);
        logger.debug('User.Controller.ts: returning status=201, ', {userId: user.id, email: user.email});

        // provide token when user is created //
        let userTokenPayload: UserTokenPayload = {id: user.id, email: user.email};
        const token = tokenManager.generateToken(userTokenPayload);
        return res.status(201).json({
            user: user,
            ...issueSession(req, res, token),
        });
    } catch(error) {
        if ((error as CaughtError)?.code === 'P2002') {
            logger.error('User.Controller.ts: createUser() - duplicate email', {email});
            return res.status(409).json({Error: "Email already registered"});
        }
        logger.error('User.Controller.ts: error creating user, returning 500, error: ', {error:error});
        res.status(500).json({Error: "Failed to create user"});
    }
};

// Doc: Retrieves the caller's record (from the JWT) with leagues and rosters. An `email` query param is ignored (#105).
// Doc: Route: GET /users/getUserRecord
export const getUserRecord = async (req: AuthRequest, res: Response) => {
    const email = req.user!.email;
    logger.debug('User.Controller.ts: Loading user record for: ', {email:email});
    try {
        const userRecord = await userService.getUserRecord(email);
        res.status(200).json(userRecord);
    } catch(error) {    
        logger.error('User.Controller.ts: Error loading user record: ', {email: email});
        res.status(500).json({Error: `Error loading record for user ${email}`});
    }
};


// Doc: Authenticates a user by verifying email and password, returns JWT token on success.
// Doc: Args: req (Request) - Express request object with body containing {email: string, password: string}, res (Response) - Express response object
// Doc: Route: Likely POST /users/login or POST /users/auth
export const authenticateUser = async (req: Request, res: Response) => {
    const {email: rawEmail, password} = req.body;
    const email = typeof rawEmail === 'string' ? normalizeEmail(rawEmail) : undefined;
    const clientIP = req.ip;

    logger.info("User.Controller: authenticateUser() - Authentication attempt initiated", {email, clientIP});

    // Validate input
    if(!email || !password) {
        logger.error('User.Controller: authenticateUser() - Missing email or password in request', {email: email, hasPassword: !!password});
        return res.status(400).json({Error: "Email and password are required"});
    }

    try {
        logger.debug('User.Controller: authenticateUser() - Fetching user record from database', {email});
        const userRecord = await userService.getUserByName(email);

        if(!userRecord) {
            logger.error('User.Controller: authenticateUser() - Authentication failed: User not found', {email, clientIP});
            return res.status(404).json({Error: "User not found"});
        }

        logger.debug('User.Controller: authenticateUser() - User found, verifying password', {email, userId: userRecord.id});
        const passwordsDoMatch = await passwordManager.comparePassword(password, userRecord.password);

        if(!passwordsDoMatch) {
            logger.error('User.Controller: authenticateUser() - Authentication failed: Invalid password', {email, userId: userRecord.id, clientIP});
            return res.status(401).json({Error: "Invalid Password"});
        }

        logger.info('User.Controller: authenticateUser() - Authentication successful, generating token', {email, userId: userRecord.id});

        let userTokenPayload: UserTokenPayload = {id: userRecord.id, email: userRecord.email};
        const token = tokenManager.generateToken(userTokenPayload);

        logger.info('User.Controller: authenticateUser() - Login successful, token issued', {email, userId: userRecord.id, clientIP});

        return res.status(200).json({
            status: "Login Successful",
            email: email,
            displayName: userRecord.displayName,
            ...issueSession(req, res, token),
        });
    } catch(error) {
        logger.error('User.Controller: authenticateUser() - Unexpected error during authentication', {email, error: error, clientIP});
        res.status(500).json({Error: "Server Error"});
    }
};

// Doc: Retrieves display names for a list of user emails.
// Doc: Args: req (Request) - body containing {emails: string[]}, res (Response)
// Doc: Route: POST /users/getDisplayNames
export const getDisplayNames = async (req: Request, res: Response) => {
    const { emails } = req.body;
    if (!emails || !Array.isArray(emails)) {
        logger.error('User.Controller.ts: getDisplayNames() - emails array missing or invalid');
        return res.status(400).json({ Error: 'emails array is required' });
    }
    logger.debug('User.Controller.ts: getDisplayNames() - request received', {count: emails.length});
    try {
        const result = await userService.getDisplayNames(emails);
        return res.status(200).json(result);
    } catch (error) {
        logger.error('User.Controller.ts: getDisplayNames() - unexpected error', {error});
        return res.status(500).json({ Error: 'Error fetching display names' });
    }
};

// Doc: Updates the display name for the authenticated user.
// Doc: Args: req (AuthRequest) - Express request with JWT user, res (Response) - Express response object
// Doc: Route: PATCH /users/displayName
export const updateDisplayName = async (req: AuthRequest<UpdateDisplayNameBody>, res: Response) => {
    const { displayName } = req.body;
    const email = req.user!.email;

    if (!displayName) {
        logger.error('User.Controller.ts: updateDisplayName() - missing displayName in body', {email});
        return res.status(400).json({ Error: 'displayName is required' });
    }

    logger.info('User.Controller.ts: updateDisplayName() - request received', {email, displayName});
    try {
        const updated = await userService.updateDisplayName(email, displayName);
        logger.info('User.Controller.ts: updateDisplayName() - updated successfully', {email, displayName: updated.displayName});
        return res.status(200).json({ displayName: updated.displayName });
    } catch(error) {
        logger.error('User.Controller.ts: updateDisplayName() - unexpected error', {email, error});
        return res.status(500).json({ Error: `Error updating display name for ${email}` });
    }
};

// Doc: Sets (or clears) a user's isAdmin flag. Admin-key protected (see user.routes.ts) — this is
// Doc: a privileged action, not something a regular JWT-authenticated user can call on themselves.
// Doc: Args: req (Request) - body containing {email: string, isAdmin: boolean}, res (Response)
// Doc: Route: POST /users/setAdmin
export const setAdmin = async (req: Request, res: Response) => {
    const { email, isAdmin } = req.body;
    if (!email || typeof isAdmin !== 'boolean') {
        logger.error('User.Controller.ts: setAdmin() - missing email or isAdmin (boolean)', {email, isAdmin});
        return res.status(400).json({ Error: 'email and isAdmin (boolean) are required' });
    }
    try {
        const updated = await userService.setAdmin(email, isAdmin);
        logger.info('User.Controller.ts: setAdmin() - updated', {email: updated.email, isAdmin: updated.isAdmin});
        return res.status(200).json({ email: updated.email, isAdmin: updated.isAdmin });
    } catch (error) {
        if ((error as CaughtError)?.code === 'P2025') {
            logger.error('User.Controller.ts: setAdmin() - user not found', {email});
            return res.status(404).json({ Error: `User ${email} not found` });
        }
        logger.error('User.Controller.ts: setAdmin() - unexpected error', {email, error});
        return res.status(500).json({ Error: `Error updating isAdmin for ${email}` });
    }
};

// Doc: Updates the caller's password (from the JWT) after verifying the old password, creates a notification.
// Doc: Body: {oldPassword, newPassword}. An `email` field is ignored (#105).
// Doc: Route: POST /users/updatePassword
export const updatePassword = async (req: AuthRequest<{ oldPassword: string; newPassword: string }>, res: Response) => {
    const {oldPassword, newPassword} = req.body;
    const email = req.user!.email;

    logger.info('User.Controller.ts: updatePassword() - request received', {email});
    const userRecord = await userService.getUserByName(email);
    if(!userRecord) {
        logger.error('User.Controller.ts: updatePassword() - user not found in database', {email});
        return res.status(404).json({Error: `User ${email} not found in database`});
    }
    logger.debug('User.Controller.ts: updatePassword() - verifying old password', {email});
    const passwordsDoMatch = await passwordManager.comparePassword(oldPassword, userRecord.password);
    if(!passwordsDoMatch) {
        logger.error('User.Controller.ts: updatePassword() - old password does not match', {email});
        return res.status(404).json({Error: `Password for ${email} does not match records`});
    }
    logger.debug('User.Controller.ts: updatePassword() - old password verified, hashing new password', {email});
    const newHashedPw = await passwordManager.hashPassword(newPassword);
    try {
        let response = await userService.updatePassword(email, newHashedPw);
        if(!response) {
            logger.error('User.Controller.ts: updatePassword() - service returned null', {email});
            return res.status(500).json({Error: `Failed to update password for ${email}`});
        }
        try {
            await notificationService.makeNewNotification("SERVER", userRecord.email, "Your password has been updated");
        } catch (notifError) {
            logger.error('User.Controller.ts: updatePassword() - notification failed (non-fatal)', {email, notifError});
        }
        logger.info('User.Controller.ts: updatePassword() - password updated successfully', {email});
        return res.status(200).json({Message: `Successfully updated password for ${email}`});
    } catch(error) {
        logger.error('User.Controller.ts: updatePassword() - unexpected error', {email, error});
        return res.status(500).json({Error: `Error updating password for ${email}`});
    }
};

// Doc: Ends a browser session by clearing the httpOnly session cookie. Public: it only clears the caller's own cookie.
// Doc: Route: POST /users/logout
export const logout = (_req: Request, res: Response) => {
    res.clearCookie(SESSION_COOKIE, authCookieOptions());
    return res.status(200).json({ status: 'Logged out' });
};
