import type { NextFunction, Response, Router } from 'express';
import jwt from 'jsonwebtoken';

// Doc: #112: admin is one role. ADMIN_EMAIL owners plus granted User.isAdmin accounts, checked by one
// Doc: helper; owners (or the admin key) grant and revoke; login and getUserRecord return isAdmin.
// Doc: TokenManager reads ADMIN_EMAIL and ADMIN_API_KEY when it loads, so each test loads a fresh copy.

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
        league: { findMany: jest.fn() },
        roster: { findMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../services/notification.service', () => ({ makeNewNotification: jest.fn(), getById: jest.fn(), updateNotifStatus: jest.fn() }));
jest.mock('../util/credentials/PasswordManager', () => ({ comparePassword: jest.fn() }));
jest.mock('cheerio', () => ({}));

type M = jest.Mock;
type TokenManager = typeof import('../util/credentials/TokenManager');
type Db = { user: Record<'findUnique' | 'findFirst' | 'update', M>; league: { findMany: M }; roster: { findMany: M } };
type Logger = Record<'debug' | 'info' | 'warn' | 'error', M>;

const KEY = 'test-admin-key';
const OWNER = 'BOSS@X.COM';
const OWNER_2 = 'DEPUTY@X.COM';
const GRANTED = 'COADMIN@X.COM';
const REGULAR = 'QUEEN@X.COM';

interface Loaded {
    tm: TokenManager;
    db: Db;
    logger: Logger;
    userController: typeof import('../controllers/user.controller');
    userService: typeof import('../services/user.service');
    adminController: typeof import('../controllers/admin.controller');
    notifController: typeof import('../controllers/notification.controller');
    notifService: Record<string, M>;
    passwordManager: { comparePassword: M };
    userRoutes: Router;
}

// Doc: Loads the modules with the given ADMIN_EMAIL value (undefined = unset), then restores the env.
const load = (adminEmail: string | undefined): Loaded => {
    const saved = { email: process.env.ADMIN_EMAIL, key: process.env.ADMIN_API_KEY };
    if (adminEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = adminEmail;
    process.env.ADMIN_API_KEY = KEY;
    let loaded!: Loaded;
    try {
        jest.isolateModules(() => {
            loaded = {
                tm: require('../util/credentials/TokenManager'),
                db: require('../db/prisma.client').default,
                logger: require('../util/logger/LoggerImpl').default,
                userController: require('../controllers/user.controller'),
                userService: require('../services/user.service'),
                adminController: require('../controllers/admin.controller'),
                notifController: require('../controllers/notification.controller'),
                notifService: require('../services/notification.service'),
                passwordManager: require('../util/credentials/PasswordManager'),
                userRoutes: require('../routes/user.routes').default,
            };
        });
    } finally {
        if (saved.email === undefined) delete process.env.ADMIN_EMAIL;
        else process.env.ADMIN_EMAIL = saved.email;
        if (saved.key === undefined) delete process.env.ADMIN_API_KEY;
        else process.env.ADMIN_API_KEY = saved.key;
    }
    return loaded;
};

const mockRes = () => {
    const res = { locals: {} } as Response & { status: M; json: M; cookie: M };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    res.cookie = jest.fn().mockReturnValue(res);
    return res;
};
const req = (over: Record<string, unknown> = {}) =>
    ({ headers: {}, body: {}, query: {}, method: 'POST', originalUrl: '/x', ip: '1.2.3.4', ...over }) as never;
const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
const jwtFor = (email: string) => jwt.sign({ id: 1, email }, process.env.JWT_SECRET ?? 'testing');

// Doc: Only GRANTED has User.isAdmin = true; every other account's flag is false.
const flagLookup = (db: Db, granted: string[] = [GRANTED]) =>
    db.user.findUnique.mockImplementation(async ({ where }: { where: { email: string } }) =>
        ({ isAdmin: granted.includes(where.email) }));

beforeEach(() => jest.clearAllMocks());

describe('ADMIN_EMAIL owner list', () => {
    it('accepts a single address, case-insensitively', () => {
        const { tm } = load('boss@x.com');
        expect(tm.ADMIN_EMAILS).toEqual([OWNER]);
        expect(tm.isAdminEmail('Boss@X.com')).toBe(true);
        expect(tm.isAdminEmail(OWNER_2)).toBe(false);
    });

    it('accepts a comma-separated list with spaces', () => {
        const { tm } = load('boss@x.com, deputy@x.com ,');
        expect(tm.ADMIN_EMAILS).toEqual([OWNER, OWNER_2]);
        expect(tm.isAdminEmail(OWNER)).toBe(true);
        expect(tm.isAdminEmail(OWNER_2)).toBe(true);
    });

    it('has no owners when unset', () => {
        const { tm } = load(undefined);
        expect(tm.ADMIN_EMAILS).toEqual([]);
        expect(tm.isAdminEmail(OWNER)).toBe(false);
    });
});

describe('isAdminUser and isAdminRecord: one rule', () => {
    it('counts owners and granted admins, and no one else', async () => {
        const { tm, db } = load('boss@x.com');
        flagLookup(db);
        expect(await tm.isAdminUser(OWNER)).toBe(true);
        expect(await tm.isAdminUser(GRANTED)).toBe(true);
        expect(await tm.isAdminUser(REGULAR)).toBe(false);
        expect(tm.isAdminRecord({ email: OWNER, isAdmin: false })).toBe(true);
        expect(tm.isAdminRecord({ email: GRANTED, isAdmin: true })).toBe(true);
        expect(tm.isAdminRecord({ email: REGULAR, isAdmin: false })).toBe(false);
    });

    it('a revoked admin gets 403 from requireAdmin on the next request', async () => {
        const { tm, db } = load('boss@x.com');
        let granted = true;
        db.user.findUnique.mockImplementation(async () => ({ isAdmin: granted }));
        const call = async () => {
            const res = mockRes();
            const next = jest.fn();
            await tm.requireAdmin(req({ user: { id: 2, email: GRANTED } }), res, next as NextFunction);
            return { res, next };
        };
        expect((await call()).next).toHaveBeenCalled();
        granted = false;
        const after = await call();
        expect(after.next).not.toHaveBeenCalled();
        expect(after.res.status).toHaveBeenCalledWith(403);
    });
});

describe('requireOwnerOrAdminKey (POST /users/setAdmin)', () => {
    const run = async (tm: TokenManager, r: Record<string, unknown>) => {
        const res = mockRes();
        const next = jest.fn();
        await tm.requireOwnerOrAdminKey(req(r), res, next as NextFunction);
        return { res, next };
    };

    it('is the only auth on the route', () => {
        const { tm, userRoutes } = load('boss@x.com');
        const handlers = userRoutes.stack.find(l => l.route?.path === '/setAdmin')?.route?.stack.map(s => s.handle);
        expect(handlers?.[0]).toBe(tm.requireOwnerOrAdminKey);
    });

    it('passes the admin key', async () => {
        const { tm } = load('boss@x.com');
        const { res, next } = await run(tm, bearer(KEY));
        expect(next).toHaveBeenCalled();
        expect(res.locals.adminActor).toBe('admin-key');
    });

    it("passes an owner's JWT", async () => {
        const { tm } = load('boss@x.com, deputy@x.com');
        const { res, next } = await run(tm, bearer(jwtFor('deputy@x.com')));
        expect(next).toHaveBeenCalled();
        expect(res.locals.adminActor).toBe(OWNER_2);
    });

    it.each([['a granted admin', GRANTED], ['a regular user', REGULAR]])('returns 403 for %s', async (_label, email) => {
        const { tm, db } = load('boss@x.com');
        flagLookup(db);
        const { res, next } = await run(tm, bearer(jwtFor(email)));
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
    });

    it('returns 401 with no credentials', async () => {
        const { tm } = load('boss@x.com');
        const { res, next } = await run(tm, {});
        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(401);
    });
});

describe('setAdmin controller', () => {
    const run = async (l: Loaded, body: object, actor = OWNER) => {
        const res = mockRes();
        res.locals.adminActor = actor;
        await l.userController.setAdmin(req({ body }), res);
        return res;
    };

    it('grants admin and logs actor, target and new value without secrets', async () => {
        const l = load('boss@x.com');
        l.db.user.update.mockResolvedValue({ email: GRANTED, isAdmin: true });
        const res = await run(l, { email: 'coadmin@x.com', isAdmin: true });
        expect(l.db.user.update).toHaveBeenCalledWith(expect.objectContaining({ where: { email: GRANTED }, data: { isAdmin: true } }));
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith({ email: GRANTED, isAdmin: true });
        expect(l.logger.info).toHaveBeenCalledWith(expect.stringContaining('setAdmin'), { actor: OWNER, target: GRANTED, isAdmin: true });
        expect(JSON.stringify([l.logger.info.mock.calls, l.logger.error.mock.calls])).not.toContain(KEY);
    });

    it('revokes a granted admin', async () => {
        const l = load('boss@x.com');
        l.db.user.update.mockResolvedValue({ email: GRANTED, isAdmin: false });
        const res = await run(l, { email: GRANTED, isAdmin: false }, 'admin-key');
        expect(res.status).toHaveBeenCalledWith(200);
        expect(l.logger.info).toHaveBeenCalledWith(expect.any(String), { actor: 'admin-key', target: GRANTED, isAdmin: false });
    });

    it('refuses to revoke an ADMIN_EMAIL owner', async () => {
        const l = load('boss@x.com, deputy@x.com');
        const res = await run(l, { email: 'Deputy@x.com', isAdmin: false });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json.mock.calls[0][0].Error).toMatch(/owner \(ADMIN_EMAIL\)/);
        expect(l.db.user.update).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown email', async () => {
        const l = load('boss@x.com');
        l.db.user.update.mockRejectedValue({ code: 'P2025' });
        const res = await run(l, { email: 'ghost@x.com', isAdmin: true });
        expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns 400 for a bad body', async () => {
        const l = load('boss@x.com');
        expect((await run(l, { email: GRANTED, isAdmin: 'yes' })).status).toHaveBeenCalledWith(400);
        expect((await run(l, { isAdmin: true })).status).toHaveBeenCalledWith(400);
    });
});

describe('the server tells the client', () => {
    const userRow = (email: string, isAdmin: boolean) => ({ id: 3, email, password: 'hash', displayName: 'Q', isAdmin, createdAt: new Date() });

    it.each([
        ['an owner without the flag', OWNER, false, true],
        ['a granted admin', GRANTED, true, true],
        ['a regular user', REGULAR, false, false],
    ])('login returns isAdmin for %s', async (_label, email, flag, expected) => {
        const l = load('boss@x.com');
        l.db.user.findUnique.mockResolvedValue(userRow(email, flag));
        l.passwordManager.comparePassword.mockResolvedValue(true);
        const res = mockRes();
        await l.userController.authenticateUser(req({ body: { email, password: 'pw' } }), res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json.mock.calls[0][0].isAdmin).toBe(expected);
    });

    it('getUserRecord returns the effective isAdmin and never the password', async () => {
        const l = load('boss@x.com');
        l.db.user.findUnique.mockResolvedValue(userRow(OWNER, false));
        l.db.league.findMany.mockResolvedValue([]);
        const record = await l.userService.getUserRecord(OWNER);
        expect(record?.userRecord.isAdmin).toBe(true);
        expect(record?.userRecord).not.toHaveProperty('password');
    });
});

describe('every admin check uses the one rule', () => {
    it('a granted admin can create notifications; a regular user gets 403', async () => {
        const l = load('boss@x.com');
        flagLookup(l.db);
        l.notifService.makeNewNotification.mockResolvedValue({ id: 1 });
        const body = { source: 'SERVER', destination: REGULAR, content: 'hi', type: 'GENERAL' };
        const ok = mockRes();
        await l.notifController.makeNewNotification(req({ user: { id: 2, email: GRANTED }, body }), ok);
        expect(ok.status).toHaveBeenCalledWith(201);
        const denied = mockRes();
        await l.notifController.makeNewNotification(req({ user: { id: 3, email: REGULAR }, body }), denied);
        expect(denied.status).toHaveBeenCalledWith(403);
    });

    it("a granted admin can resolve another user's notification", async () => {
        const l = load('boss@x.com');
        flagLookup(l.db);
        l.notifService.getById.mockResolvedValue({ id: 9, destination: REGULAR });
        l.notifService.updateNotifStatus.mockResolvedValue({ id: 9 });
        const res = mockRes();
        await l.notifController.updateNotifStatus(req({ user: { id: 2, email: GRANTED }, body: { notifId: 9 } }), res);
        expect(res.status).toHaveBeenCalledWith(200);
    });

    it('GET /admin/getJwt falls back to a granted admin when no owner has an account', async () => {
        const l = load('boss@x.com');
        l.db.user.findFirst.mockImplementation(async ({ where }: { where: { isAdmin?: boolean } }) =>
            where.isAdmin ? { id: 7, email: GRANTED } : null);
        const res = mockRes();
        await l.adminController.getAdminJwt(req(), res);
        expect(res.status).toHaveBeenCalledWith(200);
        const token = res.json.mock.calls[0][0].token;
        expect(l.tm.verifyToken(token)?.email).toBe(GRANTED);
    });

    it('GET /admin/getJwt prefers an owner and returns 404 with no admin account at all', async () => {
        const l = load('boss@x.com');
        l.db.user.findFirst.mockImplementation(async ({ where }: { where: { email?: unknown } }) =>
            where.email ? { id: 1, email: OWNER } : { id: 7, email: GRANTED });
        const res = mockRes();
        await l.adminController.getAdminJwt(req(), res);
        expect(l.tm.verifyToken(res.json.mock.calls[0][0].token)?.email).toBe(OWNER);

        l.db.user.findFirst.mockResolvedValue(null);
        const none = mockRes();
        await l.adminController.getAdminJwt(req(), none);
        expect(none.status).toHaveBeenCalledWith(404);
    });
});
