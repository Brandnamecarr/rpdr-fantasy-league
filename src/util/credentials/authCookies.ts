// Doc: Cookie helpers for browser sessions (#27). The web app keeps no credential in JavaScript:
// Doc: the user JWT and the admin session both live in httpOnly cookies that page scripts can't read.
// Doc: Bearer headers still work for the iOS app and scripts, which don't use cookies.
import { CookieOptions, Request } from 'express';

// Doc: httpOnly cookie that holds the user JWT. Set by POST /users/auth and /users/create, cleared by POST /users/logout.
export const SESSION_COOKIE = 'rpdr_session';
// Doc: httpOnly cookie that holds a short-lived admin session. Set by POST /admin/session, cleared by POST /admin/endSession.
export const ADMIN_SESSION_COOKIE = 'rpdr_admin_session';

// Doc: CSRF guard. A request authenticated by a cookie must also send this header. A custom header forces
// Doc: a CORS preflight, and CORS only allows CORS_ORIGIN, so another site can't send it with the user's cookie.
export const CLIENT_HEADER = 'x-rpdr-client';
// Doc: Sent by the admin panel on user-JWT routes (adding seasons and queens) to act as the ADMIN_EMAIL
// Doc: account through its admin session cookie, in place of the old GET /admin/getJwt token.
export const AS_ADMIN_HEADER = 'x-rpdr-as-admin';

export const SESSION_MAX_AGE_MS = 60 * 60 * 1000;       // matches the JWT's 1h expiry
export const ADMIN_SESSION_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

// Doc: AUTH_COOKIE_SAMESITE: 'lax' (default) when the web app and the API share a site, for example
// Doc: app.example.com and api.example.com. Use 'none' when they're on different sites; that forces Secure.
const sameSite = (): 'lax' | 'strict' | 'none' => {
    const value = (process.env.AUTH_COOKIE_SAMESITE ?? 'lax').toLowerCase();
    return value === 'none' || value === 'strict' ? value : 'lax';
};

// Doc: Options for both auth cookies. Secure in production, or whenever SameSite is 'none'.
export const authCookieOptions = (maxAgeMs?: number): CookieOptions => {
    const site = sameSite();
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production' || site === 'none',
        sameSite: site,
        path: '/',
        ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
    };
};

// Doc: Reads one cookie from the Cookie header. Returns undefined when it's absent.
export const readCookie = (req: Request, name: string): string | undefined => {
    const header = req.headers.cookie;
    if (!header) return undefined;
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index === -1) continue;
        if (part.slice(0, index).trim() === name) {
            try {
                return decodeURIComponent(part.slice(index + 1).trim());
            } catch {
                return undefined;
            }
        }
    }
    return undefined;
};

// Doc: True when the request carries the web client's CSRF header.
export const hasClientHeader = (req: Request): boolean => !!req.headers?.[CLIENT_HEADER];
