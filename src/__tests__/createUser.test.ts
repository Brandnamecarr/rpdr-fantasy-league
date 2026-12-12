import { Request, Response } from 'express';
import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import * as passwordManager from '../util/credentials/PasswordManager';
import { createUser } from '../controllers/user.controller';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: { user: { create: jest.fn() } },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../util/credentials/PasswordManager', () => ({
    hashPassword: jest.fn(),
}));

const FAKE_HASH = '$2b$10$fakehashfakehashfakehashfakehashfakehashfakehashfake';
const mockCreate = prisma.user.create as unknown as jest.Mock;
const mockHash = passwordManager.hashPassword as unknown as jest.Mock;
const loggerMocks = logger as unknown as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>;

// Acts like Prisma: builds the full row (hash included), then applies `select` if one is given.
const fakeCreate = (args: { data: Record<string, unknown>; select?: Record<string, boolean> }) => {
    const row: Record<string, unknown> = {
        id: 7,
        email: args.data.email,
        password: args.data.password,
        displayName: args.data.displayName ?? null,
        isAdmin: false,
        createdAt: new Date('2026-12-01T00:00:00Z'),
    };
    if (!args.select) return Promise.resolve(row);
    return Promise.resolve(Object.fromEntries(Object.keys(args.select).filter(k => args.select![k]).map(k => [k, row[k]])));
};

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.cookie = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: jest.Mock; json: jest.Mock };
};

const allLoggedText = () =>
    Object.values(loggerMocks).flatMap(m => m.mock.calls).map(call => JSON.stringify(call)).join('\n');

describe('POST /users/create (createUser)', () => {
    beforeEach(() => {
        jest.resetAllMocks();
        mockHash.mockResolvedValue(FAKE_HASH);
        mockCreate.mockImplementation(fakeCreate);
    });

    it('returns 201 with a token and a user that has no password key', async () => {
        const res = mockRes();
        await createUser({ body: { email: 'new@x.com', password: 'hunter2', displayName: 'Mama Ru' } } as Request, res);

        expect(res.status).toHaveBeenCalledWith(201);
        const body = res.json.mock.calls[0][0];
        expect(typeof body.token).toBe('string');
        expect(body.user).not.toHaveProperty('password');
        expect(JSON.stringify(body)).not.toContain(FAKE_HASH);
    });

    it('still returns id, the uppercased email and displayName', async () => {
        const res = mockRes();
        await createUser({ body: { email: 'new@x.com', password: 'hunter2', displayName: 'Mama Ru' } } as Request, res);

        const { user } = res.json.mock.calls[0][0];
        expect(user).toMatchObject({ id: 7, email: 'NEW@X.COM', displayName: 'Mama Ru' });
    });

    it('never logs the password hash or the password, on success or failure', async () => {
        await createUser({ body: { email: 'new@x.com', password: 'hunter2' } } as Request, mockRes());

        mockCreate.mockRejectedValueOnce(Object.assign(new Error(`invalid data.password: ${FAKE_HASH}`), { code: 'P9999' }));
        const res = mockRes();
        await createUser({ body: { email: 'other@x.com', password: 'hunter2' } } as Request, res);
        expect(res.status).toHaveBeenCalledWith(500);

        const logged = allLoggedText();
        expect(logged.length).toBeGreaterThan(0);
        expect(logged).not.toContain(FAKE_HASH);
        expect(logged).not.toContain('hunter2');
    });
});
