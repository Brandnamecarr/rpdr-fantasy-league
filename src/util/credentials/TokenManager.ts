// Doc: JWT token management utilities for authentication and route protection.
// Doc: Includes functions for generating, verifying tokens, and protecting routes with middleware.
import jwt from 'jsonwebtoken';
import logger from '../logger/LoggerImpl';
import { NextFunction, Request, Response } from 'express';
import { UserTokenPayload } from '../../types/domain-types';
import { AuthRequest } from '../../types/api-types';
import prisma from '../../db/prisma.client';
import { normalizeEmail } from '../email/normalizeEmail';
import { timingSafeEqual } from 'crypto';
import {
    ADMIN_SESSION_COOKIE, ADMIN_SESSION_MAX_AGE_MS, AS_ADMIN_HEADER, SESSION_COOKIE,
    hasClientHeader, readCookie,
} from './authCookies';

const ADMIN_API_KEY = process.env.ADMIN_API_KEY ?? null;

// Doc: Admin email allowlist — ADMIN_EMAIL may hold one address or a comma-separated list.
export const ADMIN_EMAILS = (process.env.ADMIN_EMAIL ?? '')
    .split(',')
    .map(normalizeEmail)
    .filter(Boolean);

// Doc: Checks whether an email is in the ADMIN_EMAIL allowlist (case-insensitive).
export const isAdminEmail = (email?: string | null): boolean =>
    !!email && ADMIN_EMAILS.includes(normalizeEmail(email));

// Doc: The one definition of "admin" (#169, #112). Two tiers:
// Doc: - owners: emails in the ADMIN_EMAIL env allowlist. Always admin; can't be changed through the API.
// Doc: - granted admins: User.isAdmin = true, set at runtime through POST /users/setAdmin.
// Doc: Every admin check (requireAdmin, notification handlers, league privacy, login's isAdmin field) goes
// Doc: through this. It reads the database on each call, so a revoked admin loses access on their next request.
// Doc: Throws on a lookup failure.
export const isAdminUser = async (email: string): Promise<boolean> => {
    if (isAdminEmail(email)) return true;
    const user = await prisma.user.findUnique({ where: { email: normalizeEmail(email) }, select: { isAdmin: true } });
    return !!user?.isAdmin;
};

// Doc: The same rule as isAdminUser for a User row the caller already loaded (login, getUserRecord), so no extra query.
export const isAdminRecord = (user: { email: string; isAdmin: boolean }): boolean =>
    isAdminEmail(user.email) || user.isAdmin;

// Doc: The account the admin key acts as (GET /admin/getJwt and protect's X-RPDR-As-Admin path): the first
// Doc: ADMIN_EMAIL owner with an account, or else the first granted admin. Null when neither exists.
export const findAdminAccount = async (): Promise<{ id: number; email: string } | null> => {
    const select = { id: true, email: true };
    if (ADMIN_EMAILS.length > 0) {
        const owner = await prisma.user.findFirst({ where: { email: { in: ADMIN_EMAILS } }, select });
        if (owner) return owner;
    }
    return prisma.user.findFirst({ where: { isAdmin: true }, orderBy: { id: 'asc' }, select });
};

export const NO_ADMIN_ACCOUNT_ERROR = 'No admin account found: create a user with an email listed in ADMIN_EMAIL, or grant one with POST /users/setAdmin';


// Doc: Secret key for JWT signing — must be set via JWT_SECRET env var.
//      Throws at startup in production if missing so misconfigured deploys fail fast.
const rawSecret = process.env.JWT_SECRET;
if (!rawSecret && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET env var must be set in production');
}
const SECRET_KEY = rawSecret ?? 'testing';

// Doc: Generates a JWT token for a user with 1 hour expiration.
// Doc: Args: user (UserTokenPayload) - User payload containing id and email
// Doc: Returns: string - Signed JWT token
export const generateToken = (user: UserTokenPayload): string => {
    logger.debug('TokenManager.generateToken() -> generating userToken for: ', {userId: user.id, email: user.email});
    return jwt.sign(user, SECRET_KEY, {expiresIn: '1h'});
};

// Doc: Verifies a JWT token and returns the decoded payload.
// Doc: Args: token (string) - The JWT token to verify
// Doc: Returns: UserTokenPayload | null - Decoded user payload or null if verification fails
export const verifyToken = (token: string) => {
    try {
        const decoded = jwt.verify(token, SECRET_KEY) as UserTokenPayload;
        logger.debug('TokenManager.verifyToken() -> verifying ', {userId: decoded.id});
        return decoded;
    } catch(error) {
        logger.error('TokenManager.verifyToken() -> error verifying/invalid token', {errorName: error instanceof Error ? error.name : 'Unknown'});
        return null;
    }
};

// Doc: Admin sessions are signed with a separate secret so a user JWT can never pass as one, or the reverse.
const ADMIN_SESSION_SECRET = `${SECRET_KEY}:admin-session`;

// Doc: Constant-time check of a submitted admin key against ADMIN_API_KEY.
export const isValidAdminKey = (key: unknown): boolean => {
    if (!ADMIN_API_KEY || typeof key !== 'string') return false;
    const given = Buffer.from(key);
    const expected = Buffer.from(ADMIN_API_KEY);
    return given.length === expected.length && timingSafeEqual(given, expected);
};

// Doc: Signs a short-lived admin session token for the rpdr_admin_session cookie (#27).
export const generateAdminSessionToken = (): string =>
    jwt.sign({ adminSession: true }, ADMIN_SESSION_SECRET, { expiresIn: Math.floor(ADMIN_SESSION_MAX_AGE_MS / 1000) });

// Doc: True when the request carries a valid admin session cookie and the web client's CSRF header.
export const hasValidAdminSession = (req: Request): boolean => {
    const token = readCookie(req, ADMIN_SESSION_COOKIE);
    if (!token || !hasClientHeader(req)) return false;
    try {
        jwt.verify(token, ADMIN_SESSION_SECRET);
        return true;
    } catch {
        return false;
    }
};

// Doc: Express middleware that protects admin routes. Passes with either:
// Doc: - Authorization: Bearer <ADMIN_API_KEY> (scripts; never expires, rotate by changing the env var), or
// Doc: - a valid rpdr_admin_session cookie plus the X-RPDR-Client header (the web admin panel, see POST /admin/session).
export const protectAdmin = (req: Request, res: Response, next: NextFunction) => {
    if (!ADMIN_API_KEY) {
        logger.error('TokenManager.protectAdmin() -> ADMIN_API_KEY env var is not set');
        return res.status(500).json({ Error: 'Admin key not configured on server' });
    }

    const authHeader = req.headers.authorization;
    const token = authHeader?.split(' ')[1] ?? undefined;

    if (token) {
        if (!isValidAdminKey(token)) {
            logger.error('TokenManager.protectAdmin() -> Invalid admin key');
            return res.status(401).json({ Error: 'Invalid admin key' });
        }
        logger.debug('TokenManager.protectAdmin() -> admin key verified');
        return next();
    }

    if (hasValidAdminSession(req)) {
        logger.debug('TokenManager.protectAdmin() -> admin session verified');
        return next();
    }

    logger.error('TokenManager.protectAdmin() -> No valid admin key or session', {method: req.method, path: req.originalUrl, ip: req.ip});
    return res.status(401).json({ Error: 'Not authorized or no token present' });
};

// Doc: Express middleware that protects routes with the caller's JWT. It reads, in order:
// Doc: 1. Authorization: Bearer <jwt> (iOS app, scripts).
// Doc: 2. With the X-RPDR-As-Admin header: a valid admin session cookie, acting as findAdminAccount().
// Doc: 3. The rpdr_session cookie. Cookie auth also requires the X-RPDR-Client header (CSRF guard, see authCookies.ts).
// Doc: Returns: void - Calls next() on success or returns 401/403/500 error response
export const protect = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    let token = authHeader?.split(' ')[1] || undefined; // Bearer <token>

    if (!token && req.headers[AS_ADMIN_HEADER]) {
        if (!hasValidAdminSession(req)) {
            logger.error('TokenManager.protect() -> as-admin request without a valid admin session', {method: req.method, path: req.originalUrl, ip: req.ip});
            return res.status(401).json({Error: 'Admin session expired or missing'});
        }
        try {
            const admin = await findAdminAccount();
            if (!admin) {
                return res.status(404).json({ Error: NO_ADMIN_ACCOUNT_ERROR });
            }
            req.user = { id: admin.id, email: normalizeEmail(admin.email) };
            return next();
        } catch (error) {
            logger.error('TokenManager.protect() -> failed to load the admin account', {error});
            return res.status(500).json({Error: 'Unable to verify admin access'});
        }
    }

    if (!token) {
        const cookieToken = readCookie(req, SESSION_COOKIE);
        if (cookieToken) {
            if (!hasClientHeader(req)) {
                logger.error('TokenManager.protect() -> cookie auth without the client header', {method: req.method, path: req.originalUrl, ip: req.ip});
                return res.status(403).json({Error: 'Missing client header'});
            }
            token = cookieToken;
        }
    }

    if(!token) {
        logger.error('TokenManager.protect() -> Not authorized or no token present.', {method: req.method, path: req.originalUrl, ip: req.ip});
        return res.status(401).json({Error: `Not Authorized or no token present`});
    }

    try {
        const decoded = jwt.verify(token, SECRET_KEY) as UserTokenPayload;
        logger.debug('TokenManager.verifyToken() -> token verified!');
        // Doc: Normalize once here so every controller's req.user.email matches stored emails.
        req.user = { ...decoded, email: normalizeEmail(decoded.email) };
        next();
    } catch(error) {
        logger.error('TokenManager.verifyToken() -> Token failed verification', {method: req.method, path: req.originalUrl, ip: req.ip, errorName: error instanceof Error ? error.name : 'Unknown'});
        res.status(401).json({Error: `Token Failed`});
    }
};

// Doc: Express middleware for routes only admins may call. Mount it AFTER `protect` (it reads req.user).
// Doc: A caller is an admin per isAdminUser: their JWT email is in the ADMIN_EMAIL allowlist or their
// Doc: User row has isAdmin = true. The admin panel's calls act as findAdminAccount(), so they pass.
// Doc: Returns: calls next() for admins; 403 for authenticated non-admins; 401 if protect didn't run; 500 on lookup failure
export const requireAdmin = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const email = req.user?.email;
    if (!email) {
        logger.error('TokenManager.requireAdmin() -> no authenticated user; mount protect first', {method: req.method, path: req.originalUrl});
        return res.status(401).json({Error: 'Not Authorized or no token present'});
    }
    try {
        if (await isAdminUser(email)) {
            return next();
        }
    } catch (error) {
        logger.error('TokenManager.requireAdmin() -> failed to look up admin flag', {email, method: req.method, path: req.originalUrl, error});
        return res.status(500).json({Error: 'Unable to verify admin access'});
    }
    logger.error('TokenManager.requireAdmin() -> non-admin attempted an admin-only route', {email, method: req.method, path: req.originalUrl, ip: req.ip});
    return res.status(403).json({Error: 'Admin access required'});
};

// Doc: Express middleware for granting and revoking admin (POST /users/setAdmin, #112). Use it instead of
// Doc: protect + requireAdmin. Passes with:
// Doc: - Authorization: Bearer <ADMIN_API_KEY>, or a valid admin session cookie (the admin panel), or
// Doc: - a user JWT (as protect reads it) for an ADMIN_EMAIL owner.
// Doc: Granted admins (User.isAdmin only) get 403, so a granted admin can't grant admin to anyone else.
// Doc: Sets res.locals.adminActor for the audit log: 'admin-key', 'admin-session' or the owner's email.
export const requireOwnerOrAdminKey = async (req: AuthRequest, res: Response, next: NextFunction) => {
    const bearer = req.headers.authorization?.split(' ')[1];
    if (bearer && isValidAdminKey(bearer)) {
        res.locals.adminActor = 'admin-key';
        return next();
    }
    if (!bearer && hasValidAdminSession(req)) {
        res.locals.adminActor = 'admin-session';
        return next();
    }
    return protect(req, res, () => {
        const email = req.user?.email;
        if (!isAdminEmail(email)) {
            logger.error('TokenManager.requireOwnerOrAdminKey() -> caller is not an ADMIN_EMAIL owner', {email, method: req.method, path: req.originalUrl, ip: req.ip});
            return res.status(403).json({Error: 'Only an owner (ADMIN_EMAIL) or the admin key can grant or revoke admin'});
        }
        res.locals.adminActor = email;
        return next();
    });
};
