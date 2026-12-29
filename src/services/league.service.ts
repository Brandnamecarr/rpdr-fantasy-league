import { Prisma, QueenSelectionMode } from "@prisma/client";
import prisma from "../db/prisma.client";
import { AvailableLeague, AvailableLeaguesPage } from "../types/api-types";
import logger from "../util/logger/LoggerImpl";
import { normalizeEmail, normalizeEmails } from '../util/email/normalizeEmail';
import { isAdminUser } from '../util/credentials/TokenManager';
import { LeagueKey } from '../util/league/leagueKey';
import { League, leagueInclude, toLeague, rosterInclude, toRoster, fanSurveyResponseInclude, toFanSurveyResponse, historyInclude, withSeason } from '../util/relations/views';
import { leagueWhere, seasonWhere, seasonIdFor, findSeasonId as findSeasonIdOrNull, queenIdsFor, userIdFor, queenPicks } from '../util/relations/resolve';

// Doc: Queries the database for a specific league by name, franchise, and season.
// Doc: Args: leaguename (string) - The league name, franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<League | null> - The league (owner and users as emails, #117) or null if not found
export const getLeague = async (leaguename: string, franchise: string, season: number, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<League | null> => {
    logger.debug('League.Service.ts: getting league with leaguename: ', {leagueName: leaguename, franchise: franchise, season: season});
    const row = await db.league.findFirst({
        where: leagueWhere({ leagueName: leaguename, franchise, season }),
        include: leagueInclude,
    });
    return row ? toLeague(row) : null;
};

// Doc: The league with this id, or null.
export const getLeagueById = async (id: number, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<League | null> => {
    const row = await db.league.findUnique({ where: { id }, include: leagueInclude });
    return row ? toLeague(row) : null;
};

// Doc: Checks that the caller may see a league (#169): its owner, a member, or an admin (ADMIN_EMAIL or
// Doc: User.isAdmin) pass. The admin lookup only runs for non-members.
// Doc: Args: rawEmail (string) - the caller's email, league ({ owner, users }) - a live or archived league
// Doc: Throws: Error('NOT_A_MEMBER') for anyone else
export const assertCanViewLeague = async (rawEmail: string, league: { owner: string; users: string[] }): Promise<void> => {
    const email = normalizeEmail(rawEmail);
    if (league.owner === email || league.users.includes(email)) return;
    if (await isAdminUser(email)) return;
    throw new Error('NOT_A_MEMBER');
};

// Doc: Loads a league by its full key for a caller who must be its owner, a member or an admin (#169).
// Doc: Returns: Promise<League | null> - null for an unknown league
// Doc: Throws: Error('NOT_A_MEMBER') when the caller may not see it
export const getLeagueForViewer = async (rawEmail: string, key: LeagueKey) => {
    const league = await getLeague(key.leagueName, key.franchise, key.season);
    if (!league) return null;
    await assertCanViewLeague(rawEmail, league);
    return league;
};

// Doc: True when a league with exactly this (franchise, season, leagueName) exists, the same match as the
// Doc: @@unique([seasonId, leagueName]) constraint. createLeague's 409 stays the real guard (#169).
export const isLeagueNameTaken = async (key: LeagueKey): Promise<boolean> => {
    const row = await prisma.league.findFirst({ where: leagueWhere(key), select: { id: true } });
    return !!row;
};

// Doc: Queries the database for all league records.
// Doc: Args: None
// Doc: Returns: Promise<League[]> - Array of all league records
export const getAllLeagues = async (): Promise<League[]> => {
    logger.debug('League.Service.ts: loading all league records');
    return (await prisma.league.findMany({ include: leagueInclude })).map(toLeague);
};

// Doc: Creates a new league in the database and creates a roster for the owner.
// Doc: Args: leaguename (string) - League name, owner (string) - Owner email, users (Array<string>) - Array of user emails, maxPlayers (number) - Max players allowed, maxQueensPerTeam (number) - Max queens per team, franchise (string) - Franchise name, season (number) - Season number, teamName (string) - Owner's team name, queens (string[]) - Owner's selected queens
// Doc: queenSelectionMode (QueenSelectionMode, default OPEN) - MANUAL stores the owner's roster with queens: []
// Doc: Every member (the owner always included) becomes a LeagueMember, in the order given (#117).
// Doc: Throws: 'SEASON_NOT_FOUND', 'USER_NOT_FOUND' (an email with no account), 'UNKNOWN_QUEEN'
// Doc: Returns: Promise<League> - The created league
export const createLeague = async (leaguename: string, rawOwner: string, rawUsers: Array<string>, maxPlayers: number, maxQueensPerTeam: number, franchise: string, season: number, teamName: string, queens: string[], queenSelectionMode: QueenSelectionMode = QueenSelectionMode.OPEN) => {
    const owner = normalizeEmail(rawOwner);
    const users = normalizeEmails(rawUsers);
    logger.debug('League.Service.ts: creatingLeague with name: ', {leaguename, owner, users, maxPlayers, maxQueensPerTeam, queenSelectionMode});

    const newLeague = await prisma.$transaction(async (tx) => {
        const seasonId = await seasonIdFor(tx, franchise, season);
        const ownerId = await userIdFor(tx, owner);
        // Doc: A member listed twice is one member.
        const memberEmails = [...new Set(users.includes(owner) ? users : [owner, ...users])];
        const memberIds: number[] = [];
        for (const email of memberEmails) memberIds.push(email === owner ? ownerId : await userIdFor(tx, email));
        const queenIds = queenSelectionMode === QueenSelectionMode.MANUAL ? [] : await queenIdsFor(tx, seasonId, queens);
        const start = Date.now();

        const league = await tx.league.create({
            data: {
                leagueName: leaguename,
                seasonId,
                ownerId,
                maxPlayers,
                maxQueensPerTeam,
                queenSelectionMode,
                // Doc: joinedAt a millisecond apart, so the members keep the order given.
                members: { create: memberIds.map((userId, i) => ({ userId, joinedAt: new Date(start + i) })) },
            },
        });

        await tx.roster.create({
            data: {
                leagueId: league.id,
                userId: ownerId,
                teamName,
                currentPoints: 0,
                queens: { create: queenPicks(queenIds) },
            },
        });

        return toLeague(await tx.league.findUniqueOrThrow({ where: { id: league.id }, include: leagueInclude }));
    });

    logger.info('League.Service.ts: createLeague() - league and owner roster created successfully', {leaguename, owner, franchise, season, queenSelectionMode});
    return newLeague;
};

// Doc: Deletes a league. Its members, rosters (with their queens and episode ledger rows), join requests and
// Doc: invite link go with it by foreign key cascade (#117). Point adjustments (#173) are keyed by a plain leagueId
// Doc: so they outlive archiving; a deleted league's are removed here (their scores cascade). One transaction (#163).
// Doc: Args: leagueName, franchise, season - the league's key (#116)
// Doc: Returns: Promise<{ league, deletedRosters, deletedJoinRequests } | null> - The deleted league and counts, or null if the league doesn't exist
export const deleteLeague = async (leagueName: string, franchise: string, season: number) => {
    logger.debug('League.Service.ts: deleteLeague() - deleting league and its rosters', {leagueName, franchise, season});

    const existing = await getLeague(leagueName, franchise, season);
    if (!existing) return null;

    const [deletedRosters, deletedJoinRequests] = await prisma.$transaction([
        prisma.roster.count({ where: { leagueId: existing.id } }),
        prisma.leagueJoinRequest.count({ where: { leagueId: existing.id } }),
        prisma.pointAdjustment.deleteMany({ where: { leagueId: existing.id } }),
        prisma.league.delete({ where: { id: existing.id } }),
    ]);
    const league = existing;

    logger.info('League.Service.ts: deleteLeague() - league, rosters and join requests deleted', {leagueName, franchise, season, deletedRosters, deletedJoinRequests});
    return { league, deletedRosters, deletedJoinRequests };
};

// Doc: Queries the database for all leagues where the user is a member.
// Doc: Args: email (string) - The user's email address
// Doc: Returns: Promise<League[]> - Array of leagues the user is part of (returns id, leagueName, franchise, season)
export const getLeaguesByUser = async (email: string) => {
    logger.debug('League.Service.ts: getLeaguesByUser() - fetching leagues for user', {email});
    const rows = await prisma.league.findMany({
        where: { members: { some: { user: { email: normalizeEmail(email) } } } },
        select: { id: true, leagueName: true, seasonRecord: { select: { franchise: true, season: true } } },
    });
    return rows.map(withSeason);
};

// Doc: Page size limits for searchAvailableLeagues (and its controller's validation).
export const AVAILABLE_LEAGUES_DEFAULT_PAGE_SIZE = 20;
export const AVAILABLE_LEAGUES_MAX_PAGE_SIZE = 50;

export interface AvailableLeaguesSearch {
    email: string;
    q?: string;
    franchise?: string;
    season?: number;
    page: number;
    pageSize: number;
}

// Doc: Escapes LIKE wildcards so a search for "100%" or "a_b" matches those characters literally.
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

// Doc: Searches leagues that still have a spot, newest first, one page at a time. Filters run in
// Doc: SQL (Prisma can't compare users' length with maxPlayers in a where), so the database only
// Doc: returns the requested page. Leaves out leagues the caller owns or plays in (emails compared
// Doc: case-insensitively). q matches leagueName case-insensitively, wildcards taken literally.
// Doc: Never returns emails: member count and spots left replace users, and the owner's
// Doc: displayName (null if unset) replaces owner. Each row also carries queenSelectionMode ('OPEN' | 'MANUAL').
export const searchAvailableLeagues = async ({ email, q, franchise, season, page, pageSize }: AvailableLeaguesSearch): Promise<AvailableLeaguesPage> => {
    logger.debug('League.Service.ts: searchAvailableLeagues() - searching', { q, franchise, season, page, pageSize });

    const caller = normalizeEmail(email);
    const playerCount = Prisma.sql`(SELECT COUNT(*) FROM "LeagueMember" m WHERE m."leagueId" = l."id")`;
    const conditions = [
        Prisma.sql`${playerCount} < l."maxPlayers"`,
        Prisma.sql`UPPER(o."email") <> ${caller}`,
        Prisma.sql`NOT EXISTS (SELECT 1 FROM "LeagueMember" m JOIN "User" mu ON mu."id" = m."userId"
                               WHERE m."leagueId" = l."id" AND UPPER(mu."email") = ${caller})`,
    ];
    if (q) conditions.push(Prisma.sql`l."leagueName" ILIKE ${`%${escapeLike(q)}%`}`);
    if (franchise) conditions.push(Prisma.sql`s."franchise" = ${franchise}`);
    if (season !== undefined) conditions.push(Prisma.sql`s."season" = ${season}`);
    const where = Prisma.join(conditions, ' AND ');
    const from = Prisma.sql`"League" l
            JOIN "ActiveSeasons" s ON s."seasonId" = l."seasonId"
            JOIN "User" o ON o."id" = l."ownerId"`;

    const [rows, counts] = await prisma.$transaction([
        prisma.$queryRaw<Omit<AvailableLeague, 'spotsLeft'>[]>`
            SELECT l."id", l."leagueName", s."franchise", s."season", l."maxPlayers", l."maxQueensPerTeam",
                   l."queenSelectionMode"::text AS "queenSelectionMode",
                   ${playerCount}::int AS "playerCount", o."displayName" AS "ownerDisplayName"
            FROM ${from}
            WHERE ${where}
            ORDER BY l."createdAt" DESC, l."id" DESC
            LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        prisma.$queryRaw<{ total: number }[]>`
            SELECT COUNT(*)::int AS "total" FROM ${from} WHERE ${where}`,
    ]);

    const leagues = rows.map((row) => ({ ...row, spotsLeft: row.maxPlayers - row.playerCount }));
    const total = counts[0]?.total ?? 0;
    logger.debug('League.Service.ts: searchAvailableLeagues() - found', { total, returned: leagues.length });
    return { leagues, total, page, pageSize };
};

// Doc: Queries LeagueHistory for every archived league the user was a part of. A league only ever
// Doc: lands in LeagueHistory once its season has been archived (see archiveLeagueSeason() below),
// Doc: so this is "the user's past leagues" by construction — no live-table cross-referencing needed.
// Doc: Args: email (string) - The user's email address
// Doc: Returns: Promise<LeagueHistory[]> - Array of the user's archived leagues
export const getInactiveLeaguesByUser = async (email: string) => {
    logger.debug('League.Service.ts: getInactiveLeaguesByUser() - fetching archived leagues for user', {email});

    const rows = await prisma.leagueHistory.findMany({
        where: { users: { has: normalizeEmail(email) } },
        include: historyInclude,
    });
    return rows.map(withSeason);
};

// Doc: Moves every League/Roster row for a franchise+season into LeagueHistory/RosterHistory, and every
// Doc: FanSurvey/FanSurveyData row into FanSurveyHistory/FanSurveyDataHistory (#120), then deletes them from the
// Doc: live tables. History rows are snapshots: owner, members, usernames, queens and votes are copied as emails and
// Doc: names (#117). Deleting the leagues cascades to their members, rosters, roster queens, join requests, invite
// Doc: links (#172) and episode ledger rows (#148), so the season's episodes can't be rescored after archiving.
// Doc: Point adjustments stay where they are, keyed by the league's original id (#173). Idempotent: with nothing
// Doc: live for that franchise+season it writes nothing. Runs on the given transaction client; the only caller is
// Doc: closeSeason (leagueOps.service.ts), in the same transaction as the finale scoring and the INACTIVE change (#122).
// Doc: Args: tx (Prisma.TransactionClient), franchise (string), season (number)
// Doc: Returns: Promise<{ archivedLeagues: number; archivedRosters: number; archivedSurveys: number; archivedSurveyResponses: number }>
export const archiveLeagueSeason = async (tx: Prisma.TransactionClient, franchise: string, season: number) => {
    logger.debug('League.Service.ts: archiveLeagueSeason() - archiving leagues, rosters and fan surveys', {franchise, season});

    const seasonId = await findSeasonIdOrNull(tx, franchise, season);
    if (seasonId === null) {
        return { archivedLeagues: 0, archivedRosters: 0, archivedSurveys: 0, archivedSurveyResponses: 0 };
    }

    const [leagues, rosters, surveys, responses] = await Promise.all([
        tx.league.findMany({ where: { seasonId }, include: leagueInclude }),
        tx.roster.findMany({ where: { league: { seasonId } }, include: rosterInclude }),
        tx.fanSurvey.findMany({ where: { seasonId } }),
        tx.fanSurveyData.findMany({ where: { survey: { seasonId } }, include: fanSurveyResponseInclude }),
    ]);

    const { count: archivedLeagues } = await tx.leagueHistory.createMany({
        data: leagues.map(toLeague).map(l => ({
            originalLeagueId: l.id,
            leagueName: l.leagueName,
            seasonId,
            owner: l.owner,
            users: l.users,
            maxPlayers: l.maxPlayers,
            maxQueensPerTeam: l.maxQueensPerTeam,
            createdAt: l.createdAt,
        })),
    });
    const { count: archivedRosters } = await tx.rosterHistory.createMany({
        data: rosters.map(toRoster).map(r => ({
            originalRecordId: r.recordId,
            leagueName: r.leagueName,
            username: r.username,
            teamName: r.teamName,
            seasonId,
            queens: r.queens,
            currentPoints: r.currentPoints,
            pointUpdates: r.pointUpdates,
        })),
    });
    // skipDuplicates: an episode archived once before (a restored backup, say) keeps its first copy.
    const { count: archivedSurveys } = await tx.fanSurveyHistory.createMany({
        data: surveys.map(sv => ({
            originalSurveyId: sv.id,
            seasonId,
            episode: sv.episode,
            startDate: sv.startDate,
            endDate: sv.endDate,
            computed: sv.computed,
            runwayTheme: sv.runwayTheme,
        })),
        skipDuplicates: true,
    });
    const { count: archivedSurveyResponses } = await tx.fanSurveyDataHistory.createMany({
        data: responses.map(toFanSurveyResponse).map(r => ({
            originalId: r.id,
            originalSurveyId: r.surveyId,
            submittedBy: r.submittedBy,
            seasonId,
            episode: r.episode,
            completedAt: r.completedAt,
            queenOfTheWeek: r.queenOfTheWeek,
            bottomOfTheWeek: r.bottomOfTheWeek,
            lipSyncWinner: r.lipSyncWinner,
            bestDressed: r.bestDressed,
            worstDressed: r.worstDressed,
            iconicMoment: r.iconicMoment,
            cringeMoment: r.cringeMoment,
        })),
    });

    // Doc: Cascades take the members, rosters, join requests, invites, ledger rows, responses and votes.
    await tx.league.deleteMany({ where: { seasonId } });
    await tx.fanSurvey.deleteMany({ where: { seasonId } });

    logger.info('League.Service.ts: archiveLeagueSeason() - archived and cleared live tables', {franchise, season, archivedLeagues, archivedRosters, archivedSurveys, archivedSurveyResponses});
    return { archivedLeagues, archivedRosters, archivedSurveys, archivedSurveyResponses };
};

// Doc: Queries every league in a franchise/season, regardless of available spots.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<League[]> - All league records matching franchise and season
export const getLeaguesByFranchiseAndSeason = async (franchise: string, season: number): Promise<League[]> => {
    logger.debug('League.Service.ts: getLeaguesByFranchiseAndSeason() - fetching leagues', {franchise, season});
    const rows = await prisma.league.findMany({ where: seasonWhere(franchise, season), include: leagueInclude });
    return rows.map(toLeague);
};
