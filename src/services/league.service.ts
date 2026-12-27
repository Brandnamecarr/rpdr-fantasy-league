import { Prisma, QueenSelectionMode } from "@prisma/client";
import prisma from "../db/prisma.client";
import { AvailableLeague, AvailableLeaguesPage } from "../types/api-types";
import logger from "../util/logger/LoggerImpl";
import { normalizeEmail, normalizeEmails } from '../util/email/normalizeEmail';
import { isAdminUser } from '../util/credentials/TokenManager';
import { LeagueKey } from '../util/league/leagueKey';

// Doc: Queries the database for a specific league by name, franchise, and season.
// Doc: Args: leaguename (string) - The league name, franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<League | null> - The league record or null if not found
export const getLeague = (leaguename: string, franchise: string, season: number) => {
    logger.debug('League.Service.ts: getting league with leaguename: ', {leagueName: leaguename, franchise: franchise, season: season});
    return prisma.league.findFirst({
        where: {
            leagueName: leaguename,
            franchise: franchise,
            season: season,
        },
    });  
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
// Doc: @@unique([franchise, season, leagueName]) constraint. createLeague's 409 stays the real guard (#169).
export const isLeagueNameTaken = async (key: LeagueKey): Promise<boolean> => {
    const row = await prisma.league.findFirst({
        where: { leagueName: key.leagueName, franchise: key.franchise, season: key.season },
        select: { id: true },
    });
    return !!row;
};

// Doc: Helper function that creates a new roster record in the database.
// Doc: Args: leagueName (string) - League name, franchise (string) - Franchise name, season (number) - Season number, teamName (string) - Team name, email (string) - User email, queens (string[]) - Array of queen names
// Doc: Returns: Promise<Roster> - The created roster record
const makeNewRoster = async (leagueName: string, franchise: string, season: number,
    teamName: string, email: string, queens: string[]
) => {
    logger.debug('League.Service.ts: makeNewRoster() - creating owner roster record', {leagueName, franchise, season, teamName, email, queensCount: queens.length});
    return await prisma.roster.create({
        data: {
            leagueName:leagueName,
            franchise: franchise,
            season: season,
            teamName: teamName,
            username: normalizeEmail(email),
            queens: queens,
            currentPoints: 0
        },
    });
};

// Doc: Queries the database for all league records.
// Doc: Args: None
// Doc: Returns: Promise<League[]> - Array of all league records
export const getAllLeagues = () => {
    logger.debug('League.Service.ts: loading all league records');
    return prisma.league.findMany();
};

// Doc: Creates a new league in the database and creates a roster for the owner.
// Doc: Args: leaguename (string) - League name, owner (string) - Owner email, users (Array<string>) - Array of user emails, maxPlayers (number) - Max players allowed, maxQueensPerTeam (number) - Max queens per team, franchise (string) - Franchise name, season (number) - Season number, teamName (string) - Owner's team name, queens (string[]) - Owner's selected queens
// Doc: queenSelectionMode (QueenSelectionMode, default OPEN) - MANUAL stores the owner's roster with queens: []
// Doc: Returns: Promise<League | null> - The created league record or null on failure
export const createLeague = async (leaguename: string, rawOwner: string, rawUsers: Array<string>, maxPlayers: number, maxQueensPerTeam: number, franchise: string, season: number, teamName: string, queens: string[], queenSelectionMode: QueenSelectionMode = QueenSelectionMode.OPEN) => {
    const owner = normalizeEmail(rawOwner);
    const users = normalizeEmails(rawUsers);
    logger.debug('League.Service.ts: creatingLeague with name: ', {leaguename, owner, users, maxPlayers, maxQueensPerTeam, queenSelectionMode});

    const newLeague = await prisma.$transaction(async (tx) => {
        const league = await tx.league.create({
            data: {
                leagueName: leaguename,
                owner,
                users,
                maxPlayers,
                maxQueensPerTeam,
                franchise,
                season,
                queenSelectionMode,
            },
        });

        await tx.roster.create({
            data: {
                leagueName: leaguename,
                franchise,
                season,
                teamName,
                username: owner,
                queens: queenSelectionMode === QueenSelectionMode.MANUAL ? [] : queens,
                currentPoints: 0,
            },
        });

        return league;
    });

    logger.info('League.Service.ts: createLeague() - league and owner roster created successfully', {leaguename, owner, franchise, season, queenSelectionMode});
    return newLeague;
};

// Doc: Deletes a league with every roster and join request associated with it, plus its invite link (#172) and
// Doc: point adjustments (#173; their scores cascade). Neither rosters nor join requests are a Prisma FK
// Doc: relation (the tables are linked only by matching franchise, season and leagueName), so cleanup
// Doc: is manual: all the deletes run in one transaction so they can't partially apply (#163).
// Doc: Args: leagueName, franchise, season - the league's key (#116)
// Doc: Returns: Promise<{ league, deletedRosters, deletedJoinRequests } | null> - The deleted league and counts, or null if the league doesn't exist
export const deleteLeague = async (leagueName: string, franchise: string, season: number) => {
    logger.debug('League.Service.ts: deleteLeague() - deleting league and its rosters', {leagueName, franchise, season});

    const existing = await getLeague(leagueName, franchise, season);
    if (!existing) return null;

    const [{ count: deletedRosters }, { count: deletedJoinRequests }, league] = await prisma.$transaction([
        prisma.roster.deleteMany({ where: { leagueName, franchise, season } }),
        prisma.leagueJoinRequest.deleteMany({ where: { leagueName, franchise, season } }),
        prisma.league.delete({ where: { id: existing.id } }),
        prisma.leagueInvite.deleteMany({ where: { leagueId: existing.id } }),
        prisma.pointAdjustment.deleteMany({ where: { leagueId: existing.id } }),
    ]);

    logger.info('League.Service.ts: deleteLeague() - league, rosters and join requests deleted', {leagueName, franchise, season, deletedRosters, deletedJoinRequests});
    return { league, deletedRosters, deletedJoinRequests };
};

// Doc: Queries the database for all leagues where the user is a member.
// Doc: Args: email (string) - The user's email address
// Doc: Returns: Promise<League[]> - Array of leagues the user is part of (returns id, leagueName, franchise, season)
export const getLeaguesByUser = (email: string) => {
    logger.debug('League.Service.ts: getLeaguesByUser() - fetching leagues for user', {email});
    return prisma.league.findMany({
        where: {
            users: {
                has: normalizeEmail(email),
            },
        },
        select: {
            id: true,
            leagueName: true,
            franchise: true,
            season: true,
        },
    });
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
    const playerCount = Prisma.sql`COALESCE(array_length(l."users", 1), 0)`;
    const conditions = [
        Prisma.sql`${playerCount} < l."maxPlayers"`,
        Prisma.sql`UPPER(l."owner") <> ${caller}`,
        Prisma.sql`NOT EXISTS (SELECT 1 FROM unnest(l."users") AS member WHERE UPPER(member) = ${caller})`,
    ];
    if (q) conditions.push(Prisma.sql`l."leagueName" ILIKE ${`%${escapeLike(q)}%`}`);
    if (franchise) conditions.push(Prisma.sql`l."franchise" = ${franchise}`);
    if (season !== undefined) conditions.push(Prisma.sql`l."season" = ${season}`);
    const where = Prisma.join(conditions, ' AND ');

    const [rows, counts] = await prisma.$transaction([
        prisma.$queryRaw<Omit<AvailableLeague, 'spotsLeft'>[]>`
            SELECT l."id", l."leagueName", l."franchise", l."season", l."maxPlayers", l."maxQueensPerTeam",
                   l."queenSelectionMode"::text AS "queenSelectionMode",
                   ${playerCount}::int AS "playerCount", u."displayName" AS "ownerDisplayName"
            FROM "League" l
            LEFT JOIN "User" u ON UPPER(u."email") = UPPER(l."owner")
            WHERE ${where}
            ORDER BY l."createdAt" DESC, l."id" DESC
            LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
        prisma.$queryRaw<{ total: number }[]>`
            SELECT COUNT(*)::int AS "total" FROM "League" l WHERE ${where}`,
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

    return prisma.leagueHistory.findMany({
        where: { users: { has: normalizeEmail(email) } },
    });
};

// Doc: Moves every League/Roster row for a franchise+season into LeagueHistory/RosterHistory, and every
// Doc: FanSurvey/FanSurveyData row into FanSurveyHistory/FanSurveyDataHistory (#120), then deletes them from the
// Doc: live tables. Also deletes the season's EpisodeRosterScore ledger rows (#148): their rosters are gone, so the
// Doc: season's episodes can't be rescored after archiving. Invite links are deleted (#172); point adjustments stay
// Doc: where they are, keyed by the league's original id (#173). Rosters are queried by franchise+season directly (a
// Doc: franchise+season can have many leagues). Idempotent: with nothing live for that franchise+season it writes
// Doc: nothing. Runs on the given transaction client; the only caller is closeSeason (leagueOps.service.ts), which
// Doc: runs it in the same transaction as the finale scoring and the INACTIVE status change (#122).
// Doc: Args: tx (Prisma.TransactionClient), franchise (string), season (number)
// Doc: Returns: Promise<{ archivedLeagues: number; archivedRosters: number; archivedSurveys: number; archivedSurveyResponses: number }>
export const archiveLeagueSeason = async (tx: Prisma.TransactionClient, franchise: string, season: number) => {
    logger.debug('League.Service.ts: archiveLeagueSeason() - archiving leagues, rosters and fan surveys', {franchise, season});

    const [leagues, rosters, surveys, responses] = await Promise.all([
        tx.league.findMany({ where: { franchise, season } }),
        tx.roster.findMany({ where: { franchise, season } }),
        tx.fanSurvey.findMany({ where: { franchise, season } }),
        tx.fanSurveyData.findMany({ where: { franchise, season } }),
    ]);

    const { count: archivedLeagues } = await tx.leagueHistory.createMany({
        data: leagues.map(l => ({
            originalLeagueId: l.id,
            leagueName: l.leagueName,
            franchise: l.franchise,
            season: l.season,
            owner: l.owner,
            users: l.users,
            maxPlayers: l.maxPlayers,
            maxQueensPerTeam: l.maxQueensPerTeam,
            createdAt: l.createdAt,
        })),
    });
    const { count: archivedRosters } = await tx.rosterHistory.createMany({
        data: rosters.map(r => ({
            originalRecordId: r.recordId,
            leagueName: r.leagueName,
            username: r.username,
            teamName: r.teamName,
            franchise: r.franchise,
            season: r.season,
            queens: r.queens,
            currentPoints: r.currentPoints,
            pointUpdates: r.pointUpdates,
        })),
    });
    // skipDuplicates: an episode archived once before (a restored backup, say) keeps its first copy.
    const { count: archivedSurveys } = await tx.fanSurveyHistory.createMany({
        data: surveys.map(sv => ({
            originalSurveyId: sv.id,
            franchise: sv.franchise,
            season: sv.season,
            episode: sv.episode,
            startDate: sv.startDate,
            endDate: sv.endDate,
            computed: sv.computed,
            runwayTheme: sv.runwayTheme,
        })),
        skipDuplicates: true,
    });
    const { count: archivedSurveyResponses } = await tx.fanSurveyDataHistory.createMany({
        data: responses.map(r => ({
            originalId: r.id,
            originalSurveyId: r.surveyId,
            submittedBy: r.submittedBy,
            franchise: r.franchise,
            season: r.season,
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

    await tx.leagueInvite.deleteMany({ where: { leagueId: { in: leagues.map(l => l.id) } } });
    await tx.league.deleteMany({ where: { franchise, season } });
    await tx.roster.deleteMany({ where: { franchise, season } });
    await tx.episodeRosterScore.deleteMany({ where: { franchise, season } });
    // FanSurveyData goes before FanSurvey: it's the one real FK relation in this schema.
    await tx.fanSurveyData.deleteMany({ where: { franchise, season } });
    await tx.fanSurvey.deleteMany({ where: { franchise, season } });

    logger.info('League.Service.ts: archiveLeagueSeason() - archived and cleared live tables', {franchise, season, archivedLeagues, archivedRosters, archivedSurveys, archivedSurveyResponses});
    return { archivedLeagues, archivedRosters, archivedSurveys, archivedSurveyResponses };
};

// Doc: Queries every league in a franchise/season, regardless of available spots.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<League[]> - All league records matching franchise and season
export const getLeaguesByFranchiseAndSeason = (franchise: string, season: number) => {
    logger.debug('League.Service.ts: getLeaguesByFranchiseAndSeason() - fetching leagues', {franchise, season});
    return prisma.league.findMany({
        where: { franchise, season },
    });
};
