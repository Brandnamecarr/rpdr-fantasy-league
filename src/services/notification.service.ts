import prisma from "../db/prisma.client";
import logger from "../util/logger/LoggerImpl";
import { normalizeEmail, normalizeNotificationSource } from '../util/email/normalizeEmail';
import { NotificationType } from "@prisma/client";
import { Notification, notificationInclude, toNotification } from '../util/relations/views';

// Doc: Queries the database for all notifications sent to a specific user's email.
// Doc: Args: email (string) - The destination email address
// Doc: Returns: Promise<Notification[]> - Array of notification records
export const getAllByUser = async (email: string): Promise<Notification[]> => {
    const notifs = (await prisma.notification.findMany({
        where: { recipient: { email: normalizeEmail(email) } },
        include: notificationInclude,
    })).map(toNotification);
    logger.debug('Notification.Service.ts: Got these notifs from DB: ', {notifs: notifs});
    return notifs;
};

// Doc: Queries the database for all unresolved notifications for a specific user.
// Doc: Args: email (string) - The destination email address
// Doc: Returns: Promise<Notification[]> - Array of active (unresolved) notification records
export const getAllActiveNotifs = async (email: string): Promise<Notification[]> => {
    const notifs = await prisma.notification.findMany({
        where: { recipient: { email: normalizeEmail(email) }, resolved: false },
        include: notificationInclude,
    });
    return notifs.map(toNotification);
};

// Doc: Fetches a single notification by its notifId — used by updateNotifStatus's controller to
// Doc: verify ownership (destination === requester) before allowing the status update.
// Doc: Args: notifId (number) - The notification ID to look up
// Doc: Returns: Promise<Notification | null> - The notification record, or null if not found
export const getById = async (notifId: number): Promise<Notification | null> => {
    const row = await prisma.notification.findUnique({ where: { notifId }, include: notificationInclude });
    return row ? toNotification(row) : null;
};

// Doc: Marks the owner's JOIN_REQUEST_RECEIVED notification(s) for a join request resolved, once the request is
// Doc: approved or denied by any route. Best effort: a failure is logged and never undoes the approval or denial.
// Doc: Args: joinRequestId (number) - The LeagueJoinRequest.id the notifications point at
// Doc: Returns: Promise<number> - How many notifications were resolved (0 on error)
export const resolveJoinRequestNotifications = async (joinRequestId: number) => {
    try {
        const { count } = await prisma.notification.updateMany({
            where: { joinRequestId, type: NotificationType.JOIN_REQUEST_RECEIVED, resolved: false },
            data: { resolved: true },
        });
        logger.debug('Notification.Service.ts: resolveJoinRequestNotifications() - resolved', {joinRequestId, count});
        return count;
    } catch(error) {
        logger.error('Notification.Service.ts: resolveJoinRequestNotifications() - failed', {joinRequestId, error});
        return 0;
    }
};

// Doc: Creates a new notification record in the database.
// Doc: Args: source (string) - The sender/source of the notification, dest (string) - The destination email address, content (string) - The notification message content,
// Doc: type (NotificationType) - Optional category, defaults to GENERIC (existing callers are unaffected), joinRequestId (number | null) - Optional LeagueJoinRequest.id reference for actionable join-request notifications, defaults to null
// Doc: The destination must be a user's email (#117: Notification.recipientId is a foreign key); for any other it returns null.
// Doc: Returns: Promise<Notification | null> - The created notification record or null on error
export const makeNewNotification = async (source: string, dest: string, content: string, type: NotificationType = NotificationType.GENERIC, joinRequestId: number | null = null): Promise<Notification | null> => {
    logger.debug('Notification.Service.ts: makeNewNotification with: ', {source: source, dest: dest, content: content, type: type, joinRequestId: joinRequestId});
    try {
        const recipient = await prisma.user.findUnique({ where: { email: normalizeEmail(dest) }, select: { id: true } });
        if (!recipient) {
            logger.error('Notification.Service.ts: makeNewNotification - no user with the destination email', {dest});
            return null;
        }
        const newNotif = toNotification(await prisma.notification.create({
            data: {
                source: normalizeNotificationSource(source),
                recipientId: recipient.id,
                content: content,
                type: type,
                joinRequestId: joinRequestId,
            },
            include: notificationInclude,
        }));
        logger.debug('Notification.Service.ts: New Notification Created: ', newNotif);
        return newNotif;
    } catch(error) {
        logger.error('Notification.Service.ts: makeNewNotification Error: ', {error: error});
        return null;
    }
};

// Doc: Updates a notification's status to resolved (marks as read).
// Doc: Args: notifId (number) - The notification ID to update
// Doc: Returns: Promise<Notification | undefined> - The updated notification record or undefined on error
export const updateNotifStatus = async (notifId: number): Promise<Notification | undefined> => {
    logger.debug('Notification.Service.ts: updateNotifStatus with notifId: ', {notifId: notifId});
    try {
        let updatedPayload = {
            resolved: true,
        };
        const response = toNotification(await prisma.notification.update({
                where: {
                    notifId: notifId,
                },
                data: updatedPayload,
                include: notificationInclude,
            }));
            logger.debug('Notification.Service.ts: returning response: ', {response: response.notifId});
        return response;
    } catch(error) {
        logger.error('Notification.Service.ts: Error in updateNotifStatus: ', {error: error});
    }
};