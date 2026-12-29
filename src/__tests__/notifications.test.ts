import { Request, Response } from 'express';
import prisma from '../db/prisma.client';
import { getAllActiveNotifs, getUserNotifs } from '../controllers/notification.controller';
import { resolveJoinRequestNotifications } from '../services/notification.service';

jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        notification: { findMany: jest.fn(), updateMany: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
// The caller is an admin: admins must still see only their own notifications.
jest.mock('../util/credentials/TokenManager', () => ({ isAdminEmail: () => true }));

type M = jest.Mock;
const db = prisma as unknown as { notification: { findMany: M; updateMany: M } };
const ADMIN = 'ADMIN@X.COM';

const mockRes = () => {
    const res: Partial<Response> = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    return res as Response & { status: M; json: M };
};
const asAdmin = () => ({ user: { id: 1, email: ADMIN }, body: {} }) as unknown as Request;

beforeEach(() => {
    jest.resetAllMocks();
    db.notification.findMany.mockResolvedValue([]);
});

describe('notifications are scoped to the caller, admins included', () => {
    it('POST /notifications/get returns only the admin\'s own notifications', async () => {
        const res = mockRes();
        await getUserNotifs(asAdmin(), res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.notification.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { recipient: { email: ADMIN } } }));
    });

    it('POST /notifications/getAllActive returns only the admin\'s own unresolved notifications', async () => {
        const res = mockRes();
        await getAllActiveNotifs(asAdmin(), res);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(db.notification.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { recipient: { email: ADMIN }, resolved: false } }));
    });
});

describe('resolveJoinRequestNotifications', () => {
    it('resolves the open JOIN_REQUEST_RECEIVED notifications for that request', async () => {
        db.notification.updateMany.mockResolvedValue({ count: 1 });
        expect(await resolveJoinRequestNotifications(7)).toBe(1);
        expect(db.notification.updateMany).toHaveBeenCalledWith({
            where: { joinRequestId: 7, type: 'JOIN_REQUEST_RECEIVED', resolved: false },
            data: { resolved: true },
        });
    });

    it('returns 0 instead of throwing when the update fails', async () => {
        db.notification.updateMany.mockRejectedValue(new Error('db down'));
        expect(await resolveJoinRequestNotifications(7)).toBe(0);
    });
});
