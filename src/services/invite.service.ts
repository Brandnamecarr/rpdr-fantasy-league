import { randomBytes } from 'crypto';
import { ActivityStatus, JoinRequestStatus, LeagueInvite, Prisma } from '@prisma/client';
import { League, Roster, leagueInclude, toLeague } from '../util/relations/views';
import prisma from '../db/prisma.client';
import { AvailableLeague } from '../types/api-types';
import logger from '../util/logger/LoggerImpl';
import { normalizeEmail } from '../util/email/normalizeEmail';
import { getSeasonRecord } from './activeSeasons.service';
import { addUserToLeague, validateRegistrationQueens } from './leagueOps.service';
import { resolveJoinRequestNotifications } from './notification.service';

// Doc: Thrown when an invite's queens break the league's rules. The message is safe to show. Maps to 400.
export class InvalidQueensError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidQueensError';
    }
}

// Doc: 128 random bits, URL-safe. The code lets anyone signed in join the league, so never log it.
const newInviteCode = (): string => randomBytes(16).toString('base64url');

const findLeague = async (db: Prisma.TransactionClient | typeof prisma, id: number): Promise<League | null> => {
    const row = await db.league.findUnique({ where: { id }, include: leagueInclude });
    return row ? toLeague(row) : null;
};

const requireOwnedLeague = async (rawEmail: string, leagueId: number): Promise<League> => {
    const league = await findLeague(prisma, leagueId);
    if (!league) throw new Error('LEAGUE_NOT_FOUND');
    if (league.owner !== normalizeEmail(rawEmail)) throw new Error('NOT_OWNER');
    return league;
};

// Doc: Returns the league's invite, creating it the first time the owner asks (#172).
// Doc: Throws: LEAGUE_NOT_FOUND, NOT_OWNER
export const getOrCreateInvite = async (email: string, leagueId: number): Promise<LeagueInvite> => {
    await requireOwnedLeague(email, leagueId);
    return prisma.leagueInvite.upsert({
        where: { leagueId },
        create: { leagueId, code: newInviteCode() },
        update: {},
    });
};

// Doc: Replaces the league's invite code, so the old link stops working at once (#172).
// Doc: Throws: LEAGUE_NOT_FOUND, NOT_OWNER
export const resetInvite = async (email: string, leagueId: number): Promise<LeagueInvite> => {
    await requireOwnedLeague(email, leagueId);
    const code = newInviteCode();
    const invite = await prisma.leagueInvite.upsert({
        where: { leagueId },
        create: { leagueId, code },
        update: { code, createdAt: new Date() },
    });
    logger.info('Invite.Service.ts: resetInvite() - invite link reset', { leagueId });
    return invite;
};

// Doc: Refuses a caller who can't join. Throws: ALREADY_MEMBER, SEASON_OVER, LEAGUE_FULL
const assertCanJoin = async (email: string, league: League): Promise<void> => {
    if (league.users.includes(email)) throw new Error('ALREADY_MEMBER');
    const season = await getSeasonRecord(league.franchise, league.season);
    // Doc: endedAt is set once the finale is scored, before the season is closed and archived (#122).
    if (!season || season.activityStatus === ActivityStatus.INACTIVE || season.endedAt) throw new Error('SEASON_OVER');
    if (league.users.length >= league.maxPlayers) throw new Error('LEAGUE_FULL');
};

const findInvitedLeague = async (code: string): Promise<League> => {
    const invite = await prisma.leagueInvite.findUnique({ where: { code } });
    const league = invite && await findLeague(prisma, invite.leagueId);
    if (!league) throw new Error('INVITE_NOT_FOUND');
    return league;
};

// Doc: What the invite page shows. Same shape as an available league, so it never carries emails (#172).
// Doc: Throws: INVITE_NOT_FOUND, ALREADY_MEMBER, SEASON_OVER, LEAGUE_FULL
export const getInvitedLeague = async (rawEmail: string, code: string): Promise<AvailableLeague> => {
    const league = await findInvitedLeague(code);
    await assertCanJoin(normalizeEmail(rawEmail), league);
    const owner = await prisma.user.findUnique({ where: { email: league.owner }, select: { displayName: true } });
    return {
        id: league.id,
        leagueName: league.leagueName,
        franchise: league.franchise,
        season: league.season,
        maxPlayers: league.maxPlayers,
        maxQueensPerTeam: league.maxQueensPerTeam,
        queenSelectionMode: league.queenSelectionMode,
        playerCount: league.users.length,
        spotsLeft: league.maxPlayers - league.users.length,
        ownerDisplayName: owner?.displayName ?? null,
    };
};

// Doc: Joins the invite's league at once, with no owner approval (#172). The League row is locked while the code,
// Doc: the member list and the size are checked again, so two joins can't both take the last spot. The caller's
// Doc: pending join requests for this league become APPROVED and the owner's notifications for them are closed.
// Doc: Throws: INVITE_NOT_FOUND, ALREADY_MEMBER, SEASON_OVER, LEAGUE_FULL, or InvalidQueensError
export const joinByInvite = async (rawEmail: string, code: string, teamName: string, queens: string[] | undefined): Promise<Roster> => {
    const email = normalizeEmail(rawEmail);
    const invited = await findInvitedLeague(code);
    await assertCanJoin(email, invited);
    const queenError = await validateRegistrationQueens(invited, queens);
    if (queenError) throw new InvalidQueensError(queenError);

    const { roster, requestIds } = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "League" WHERE "id" = ${invited.id} FOR UPDATE`;
        const invite = await tx.leagueInvite.findUnique({ where: { code } });
        const league = await findLeague(tx, invited.id);
        if (!invite || !league) throw new Error('INVITE_NOT_FOUND');
        await assertCanJoin(email, league);

        const created = await addUserToLeague(email, teamName, league, queens ?? [], league.franchise, league.season, tx);
        if (!created) throw new Error('LEAGUE_FULL');

        const pending = await tx.leagueJoinRequest.findMany({
            where: { leagueId: league.id, requesterUser: { email }, status: JoinRequestStatus.PENDING },
            select: { id: true },
        });
        const ids = pending.map(r => r.id);
        if (ids.length > 0) {
            await tx.leagueJoinRequest.updateMany({ where: { id: { in: ids } }, data: { status: JoinRequestStatus.APPROVED } });
        }
        return { roster: created, requestIds: ids };
    });

    await Promise.all(requestIds.map(id => resolveJoinRequestNotifications(id)));
    logger.info('Invite.Service.ts: joinByInvite() - joined league by invite', { leagueId: invited.id, email, resolvedRequests: requestIds.length });
    return roster;
};
