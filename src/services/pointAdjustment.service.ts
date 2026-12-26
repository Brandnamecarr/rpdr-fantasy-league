import { League, PointAdjustment, PointAdjustmentScore, Prisma, Roster } from '@prisma/client';
import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import { normalizeEmail } from '../util/email/normalizeEmail';

export type AdjustmentWithScores = PointAdjustment & { scores: PointAdjustmentScore[] };

// Doc: An adjustment after it was made or undone, with the rosters whose points it changed.
export interface AdjustmentResult {
    adjustment: AdjustmentWithScores;
    rosters: Roster[];
}

const requireOwner = (rawEmail: string, league: League): void => {
    if (league.owner !== normalizeEmail(rawEmail)) throw new Error('NOT_OWNER');
};

// Doc: Adds (or, when negative, removes) points for queens in one league (#173). Each roster gets `points` once per
// Doc: listed queen it has now, its total is floored at 0, and what was really applied is stored so undo can reverse it.
// Doc: Only currentPoints changes: pointUpdates holds weekly entries, and fan survey points merge into its last one.
// Doc: Throws: LEAGUE_NOT_FOUND, NOT_OWNER, UNKNOWN_QUEEN
export const createPointAdjustment = async (
    email: string, leagueId: number, reason: string, queens: string[], points: number
): Promise<AdjustmentResult> => {
    const league = await prisma.league.findUnique({ where: { id: leagueId } });
    if (!league) throw new Error('LEAGUE_NOT_FOUND');
    requireOwner(email, league);
    const { leagueName, franchise, season } = league;

    const cast = await prisma.queen.findMany({ where: { franchise, season, name: { in: queens } }, select: { name: true } });
    const known = new Set(cast.map(q => q.name));
    if (queens.some(q => !known.has(q))) throw new Error('UNKNOWN_QUEEN');

    const result = await prisma.$transaction(async (tx) => {
        // Doc: Lock the league's rosters, in a fixed order, so adjustments and undos run one after another.
        await tx.$queryRaw`
            SELECT "recordId" FROM "Roster"
            WHERE "franchise" = ${franchise} AND "season" = ${season} AND "leagueName" = ${leagueName}
            ORDER BY "recordId" FOR UPDATE`;
        const affected = await tx.roster.findMany({
            where: { franchise, season, leagueName, queens: { hasSome: queens } },
            orderBy: { recordId: 'asc' },
        });

        const rosters: Roster[] = [];
        const scores: { rosterRecordId: number; applied: number }[] = [];
        for (const roster of affected) {
            const earned = points * queens.filter(q => roster.queens.includes(q)).length;
            const newTotal = Math.max(0, roster.currentPoints + earned);
            rosters.push(await tx.roster.update({
                where: { recordId: roster.recordId },
                data: { currentPoints: { set: newTotal } },
            }));
            scores.push({ rosterRecordId: roster.recordId, applied: newTotal - roster.currentPoints });
        }
        const adjustment = await tx.pointAdjustment.create({
            data: { leagueId, reason, queens, points, scores: { create: scores } },
            include: { scores: true },
        });
        return { adjustment, rosters };
    });

    logger.info('PointAdjustment.Service.ts: createPointAdjustment() - applied', { leagueId, adjustmentId: result.adjustment.id, points, queens, rosters: result.rosters.length });
    return result;
};

// Doc: Takes back exactly the points an adjustment applied to each roster, still floored at 0 (#173). The row is kept
// Doc: with undoneAt set. Rosters removed since then are skipped. Only works while the league is live.
// Doc: Throws: ADJUSTMENT_NOT_FOUND, LEAGUE_NOT_FOUND, NOT_OWNER, ALREADY_UNDONE
export const undoPointAdjustment = async (email: string, adjustmentId: number): Promise<AdjustmentResult> => {
    const existing = await prisma.pointAdjustment.findUnique({ where: { id: adjustmentId } });
    if (!existing) throw new Error('ADJUSTMENT_NOT_FOUND');
    const league = await prisma.league.findUnique({ where: { id: existing.leagueId } });
    if (!league) throw new Error('LEAGUE_NOT_FOUND');
    requireOwner(email, league);

    const result = await prisma.$transaction(async (tx) => {
        // Doc: Claims the undo: of two calls at once, the second matches no row.
        const claim = await tx.pointAdjustment.updateMany({
            where: { id: adjustmentId, undoneAt: null },
            data: { undoneAt: new Date() },
        });
        if (claim.count === 0) throw new Error('ALREADY_UNDONE');
        const adjustment = await tx.pointAdjustment.findUniqueOrThrow({ where: { id: adjustmentId }, include: { scores: true } });

        const appliedTo = new Map(adjustment.scores.map(s => [s.rosterRecordId, s.applied]));
        const ids = [...appliedTo.keys()];
        const rosters: Roster[] = [];
        if (ids.length > 0) {
            await tx.$queryRaw`SELECT "recordId" FROM "Roster" WHERE "recordId" IN (${Prisma.join(ids)}) ORDER BY "recordId" FOR UPDATE`;
            const current = await tx.roster.findMany({ where: { recordId: { in: ids } }, orderBy: { recordId: 'asc' } });
            for (const roster of current) {
                const newTotal = Math.max(0, roster.currentPoints - (appliedTo.get(roster.recordId) ?? 0));
                rosters.push(await tx.roster.update({
                    where: { recordId: roster.recordId },
                    data: { currentPoints: { set: newTotal } },
                }));
            }
        }
        return { adjustment, rosters };
    });

    logger.info('PointAdjustment.Service.ts: undoPointAdjustment() - undone', { adjustmentId, leagueId: league.id, rosters: result.rosters.length });
    return result;
};

// Doc: Every adjustment in a league, newest first, undone ones included. For the league's members only (#173).
// Doc: A closed season's league is read from LeagueHistory, whose originalLeagueId is the live league's id.
// Doc: Throws: LEAGUE_NOT_FOUND, NOT_A_MEMBER
export const getPointAdjustments = async (rawEmail: string, leagueId: number): Promise<AdjustmentWithScores[]> => {
    const select = { owner: true, users: true };
    const league = await prisma.league.findUnique({ where: { id: leagueId }, select })
        ?? await prisma.leagueHistory.findUnique({ where: { originalLeagueId: leagueId }, select });
    if (!league) throw new Error('LEAGUE_NOT_FOUND');
    const email = normalizeEmail(rawEmail);
    if (league.owner !== email && !league.users.includes(email)) throw new Error('NOT_A_MEMBER');
    return prisma.pointAdjustment.findMany({
        where: { leagueId },
        include: { scores: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
};
