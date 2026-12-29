import { Server } from 'http';
import { AddressInfo } from 'net';
import * as bcrypt from 'bcrypt';
import type { Express } from 'express';

// Doc: #27: browser sessions use httpOnly cookies plus the X-RPDR-Client header; Bearer still works.
process.env.ADMIN_API_KEY = 'test-admin-key';
process.env.ADMIN_EMAIL = 'boss@x.com';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        user: { findUnique: jest.fn(), findFirst: jest.fn() },
        league: { findMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('cheerio', () => ({}));

type M = jest.Mock;
let db: { user: { findUnique: M; findFirst: M }; league: { findMany: M } };
let server: Server;
let base: string;

const CLIENT = { 'X-RPDR-Client': 'web' };
const JSON_HEADERS = { 'Content-Type': 'application/json', Connection: 'close' };

const cookieFrom = (res: Response, name: string): string | undefined =>
    res.headers.getSetCookie().find(c => c.startsWith(`${name}=`));
const cookiePair = (setCookie: string) => setCookie.split(';')[0];

const login = (headers: Record<string, string> = {}) =>
    fetch(`${base}/users/auth`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, ...headers },
        body: JSON.stringify({ email: 'queen@x.com', password: 'pw' }),
    });

beforeAll(async () => {
    // Doc: Import after the env vars above, since TokenManager reads them at load time.
    const app = (await import('../app')).default as Express;
    db = (await import('../db/prisma.client')).default as unknown as typeof db;
    server = app.listen(0);
    await new Promise<void>((r) => server.once('listening', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(async () => {
    jest.clearAllMocks();
    db.user.findUnique.mockResolvedValue({ id: 3, email: 'QUEEN@X.COM', displayName: 'Q', password: await bcrypt.hash('pw', 4) });
    db.user.findFirst.mockResolvedValue({ id: 1, email: 'BOSS@X.COM' });
    db.league.findMany.mockResolvedValue([]);
});

describe('user session cookie', () => {
    it('a web login sets an httpOnly cookie and returns no token', async () => {
        const res = await login(CLIENT);
        const body = await res.json();

        expect(res.status).toBe(200);
        expect(body.token).toBeUndefined();
        expect(cookieFrom(res, 'rpdr_session')).toMatch(/HttpOnly/i);
    });

    it('a login without the client header (iOS) still gets the token in the body', async () => {
        const body = await (await login()).json();
        expect(typeof body.token).toBe('string');
    });

    it('the cookie authenticates only with the client header', async () => {
        const cookie = cookiePair(cookieFrom(await login(CLIENT), 'rpdr_session')!);

        const without = await fetch(`${base}/league/allUserLeagues`, { headers: { Cookie: cookie, Connection: 'close' } });
        const withHeader = await fetch(`${base}/league/allUserLeagues`, { headers: { Cookie: cookie, Connection: 'close', ...CLIENT } });

        expect(without.status).toBe(403);
        expect(withHeader.status).toBe(200);
        expect(db.league.findMany.mock.calls[0][0].where.members.some.user.email).toBe('QUEEN@X.COM');
    });

    it('a Bearer token still works', async () => {
        const { token } = await (await login()).json();
        const res = await fetch(`${base}/league/allUserLeagues`, { headers: { Authorization: `Bearer ${token}`, Connection: 'close' } });
        expect(res.status).toBe(200);
    });

    it('logout clears the cookie', async () => {
        const res = await fetch(`${base}/users/logout`, { method: 'POST', headers: { ...JSON_HEADERS, ...CLIENT } });
        expect(res.status).toBe(200);
        expect(cookieFrom(res, 'rpdr_session')).toMatch(/Expires=Thu, 01 Jan 1970/);
    });
});

describe('admin session cookie', () => {
    const startSession = (key: string) =>
        fetch(`${base}/admin/session`, { method: 'POST', headers: { ...JSON_HEADERS, ...CLIENT }, body: JSON.stringify({ key }) });

    it('a wrong key gets 401 and no cookie', async () => {
        const res = await startSession('nope');
        expect(res.status).toBe(401);
        expect(cookieFrom(res, 'rpdr_admin_session')).toBeUndefined();
    });

    it('the session cookie passes protectAdmin with the client header, and not without it', async () => {
        const cookie = cookiePair(cookieFrom(await startSession('test-admin-key'), 'rpdr_admin_session')!);

        const ok = await fetch(`${base}/admin/getJwt`, { headers: { Cookie: cookie, Connection: 'close', ...CLIENT } });
        const noHeader = await fetch(`${base}/admin/getJwt`, { headers: { Cookie: cookie, Connection: 'close' } });
        const noCookie = await fetch(`${base}/admin/getJwt`, { headers: { Connection: 'close', ...CLIENT } });

        expect(ok.status).toBe(200);
        expect(noHeader.status).toBe(401);
        expect(noCookie.status).toBe(401);
    });

    it('a user session cookie does not pass protectAdmin', async () => {
        const cookie = cookiePair(cookieFrom(await login(CLIENT), 'rpdr_session')!);
        const res = await fetch(`${base}/admin/getJwt`, { headers: { Cookie: cookie, Connection: 'close', ...CLIENT } });
        expect(res.status).toBe(401);
    });

    it('X-RPDR-As-Admin acts as the ADMIN_EMAIL account on user-JWT routes', async () => {
        const cookie = cookiePair(cookieFrom(await startSession('test-admin-key'), 'rpdr_admin_session')!);

        const res = await fetch(`${base}/league/allUserLeagues`, {
            headers: { Cookie: cookie, Connection: 'close', ...CLIENT, 'X-RPDR-As-Admin': '1' },
        });
        const noSession = await fetch(`${base}/league/allUserLeagues`, {
            headers: { Connection: 'close', ...CLIENT, 'X-RPDR-As-Admin': '1' },
        });

        expect(res.status).toBe(200);
        expect(db.league.findMany.mock.calls[0][0].where.members.some.user.email).toBe('BOSS@X.COM');
        expect(noSession.status).toBe(401);
    });
});
