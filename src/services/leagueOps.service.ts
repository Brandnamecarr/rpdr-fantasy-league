import prisma from "../db/prisma.client";
import logger from "../util/logger/LoggerImpl";
import { normalizeEmail } from '../util/email/normalizeEmail';

import { getLeague, getLeagueById, deleteLeague, archiveLeagueSeason, assertCanViewLeague } from "./league.service";
import { getSeasonRecord } from "./activeSeasons.service";
import { getByFranchiseAndSeason as getQueensByFranchiseAndSeason } from "./queen.service";
// SUBSCRIPTION-SHELVED: see #159
// import { isOverFreeLeagueLimit } from "./subscription.service";
import * as notificationService from "./notification.service";
import { BracketName, Prisma, EpisodeRole, FanSurveyCategory, SeasonFinaleCategory } from '@prisma/client';
import {
    League, Roster, LeagueJoinRequest, leagueInclude, toLeague, rosterInclude, toRoster, joinRequestInclude, toJoinRequest,
    episodeResultInclude, toEpisodeResult, EPISODE_ROLE_FIELDS, EpisodeResultQueens, fanSurveyInclude, toFanSurvey,
    fanSurveyResponseInclude, toFanSurveyResponse, toFanSurveyVotes, FAN_SURVEY_FIELDS, FanSurveyVotes,
    FINALE_FIELDS, FinaleVotes, finaleResponseInclude, toFinaleResponse, historyInclude, withSeason,
} from '../util/relations/views';
import { leagueWhere, seasonWhere, seasonIdFor, findSeasonId, queenIdMap, queenIdsFor, userIdFor, queenPicks } from '../util/relations/resolve';
import { RosterWithDisplayName, LeaderboardRoster } from '../types/api-types';
import { TalliedEpisodeSurvey, FanSurveyComputeResult } from '../types/domain-types';
import { LeagueKey, isUniqueViolation } from '../util/league/leagueKey';
import {WeeklyBonusPoints, PointManipulation, LeaguePointAwards, FanSurveyPoints} from '../enums/enums';
import { QueenStatus, JoinRequestStatus, NotificationType, QueenSelectionMode, ActivityStatus } from "@prisma/client";

// Doc: Thrown when an episode's scoring (weeklyUpdate, #108) or survey bonus (weeklySurvey, #147) was already
// Doc: applied. Nothing is written when it is thrown. Controllers map it to 409.
export class AlreadyAppliedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AlreadyAppliedError';
    }
}

// Doc: Thrown by rescoreEpisode when the episode has no EpisodeResult, so there is nothing to rescore (#148). Maps to 404.
export class EpisodeNotScoredError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'EpisodeNotScoredError';
    }
}

// Doc: Thrown by rescoreEpisode when the episode was scored before #148 and has no EpisodeRosterScore
// Doc: rows, so its points can't be undone from stored data. Maps to 409.
export class RescoreUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RescoreUnavailableError';
    }
}

// Doc: Interactive transactions that rewrite every roster in a season can run past Prisma's 5s default.
const SCORING_TX_OPTIONS = { timeout: 30_000, maxWait: 10_000 };

// Doc: Helper function that calculates point changes for queens based on weekly episode results.
// Doc: Args: maxiWinner (string[]) - Maxi challenge winners, isSnatchGame (boolean) - Whether episode is Snatch Game, miniWinner (string[]) - Mini challenge winners, topQueens (string[]) - Top placement queens, safeQueens (string[]) - Safe queens, bottomQueens (string[]) - Bottom placement queens, lipSyncWinner (string[]) - Lip sync winners, eliminated (string[]) - Eliminated queens
// Doc: Returns: Record<string, number> - Object mapping queen names to their point changes
const weeklyUpdateObjectHelper = (maxiWinner: string[], isSnatchGame: boolean, miniWinner: string[],
    topQueens: string[], safeQueens: string[], bottomQueens: string[], lipSyncWinner: string[],
    eliminated: string[]
    ) => {
        logger.debug('LeagueOps.Service.ts: weeklyUpdateObjectHelper() - building score map', {maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated});
        // make update obj //
        let weeklyQueenScores: Record<string, number> = {};

        let maxiPointIncrease = isSnatchGame ? PointManipulation.SNATCH_GAME_WIN : PointManipulation.MAXI_CHALLENGE_WIN;
        // Bottom/Eliminated
        bottomQueens.forEach(q => weeklyQueenScores[q] = PointManipulation.BOTTOM_THREE_PLACEMENT);
        eliminated.forEach(q => weeklyQueenScores[q] = PointManipulation.ELIMINATED);
        
        // Safe
        safeQueens.forEach(q => weeklyQueenScores[q] = PointManipulation.SAFE_PLACEMENT);
        
        // Tops (High placement)
        topQueens.forEach(q => weeklyQueenScores[q] = PointManipulation.TOP_PLACEMENT);
        
        // Maxi Winners (Highest priority - will overwrite a Top placement if queen is in both)
        maxiWinner.forEach(q => weeklyQueenScores[q] = maxiPointIncrease);

        // 2. Handle Independent Bonuses (Add-ons)
        // If Mini Wins or Lip Sync Wins are "extra" points on top of their placement:
        miniWinner.forEach(q => {
            weeklyQueenScores[q] = (weeklyQueenScores[q] || 0) + PointManipulation.MINI_CHALLENGE_WIN;
        });

        lipSyncWinner.forEach(q => {
            weeklyQueenScores[q] = (weeklyQueenScores[q] || 0) + PointManipulation.WINS_LIPSYNCH;
        });

        logger.debug('LeagueOps.Service.ts: weeklyUpdateObjectHelper() - score map built', {scoredQueens: Object.keys(weeklyQueenScores).length});
        return weeklyQueenScores;
    };

// Doc: Processes weekly episode results and updates all affected rosters' points using a database transaction.
// Doc: Args: franchise, season, episode - identify the episode; maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated - episode result data; bracketName - optional bracket filter
// Doc: Returns: Promise<Roster[] | null> - Array of updated roster records or null on failure
// Doc: Throws AlreadyAppliedError if the episode already has an EpisodeResult; nothing is written then (#108).
export const weeklyUpdate = async (franchise: string, season: number, episode: number, maxiWinner: string[], isSnatchGame: boolean, miniWinner: string[], topQueens: string[],
    safeQueens: string[], bottomQueens: string[], lipSyncWinner: string[], eliminated: string[], bracketName?: BracketName) => {
        logger.info('LeagueOps.Service.ts: weeklyUpdate() - processing weekly episode results', {franchise, season, episode, maxiWinner, isSnatchGame, eliminated, bracketName});

        // make weeklyQueenUpdateScores object:
        let weeklyQueenScores = weeklyUpdateObjectHelper(maxiWinner, isSnatchGame, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated);
        if(!weeklyQueenScores) {
            logger.error('LeagueOps.Service.ts: weeklyQueenScores is null');
            return null;
        }

        // Apply bracket filter when bracketName is supplied
        if (bracketName) {
            const filtered = await applyBracketFilter(weeklyQueenScores, franchise, season, bracketName);
            if (!filtered) {
                logger.error('LeagueOps.Service.ts: weeklyUpdate() - bracket not found', {franchise, season, bracketName});
                return null;
            }
        }

        // The already-scored check and every write run in one transaction (#108). Creating the
        // EpisodeResult row first claims the episode: a concurrent call for the same episode blocks on
        // the unique key, then fails with P2002 and rolls back without writing anything.
        try {
            const results = await prisma.$transaction(async (tx) => {
                const seasonId = await seasonIdFor(tx, franchise, season);
                const existing = await tx.episodeResult.findUnique({
                    where: { seasonId_episode: { seasonId, episode } },
                });
                if (existing) {
                    throw new AlreadyAppliedError(`Episode ${episode} of ${franchise} season ${season} is already scored`);
                }
                const resultQueens = { maxiWinner, miniWinner, topQueens, safeQueens, bottomQueens, lipSyncWinner, eliminated };
                const queenRows = await episodeQueenRows(tx, seasonId, resultQueens);
                const bracketId = await bracketIdFor(tx, seasonId, bracketName);
                try {
                    await tx.episodeResult.create({
                        data: { seasonId, episode, isSnatchGame, bracketId, queens: { create: queenRows } },
                    });
                } catch (error) {
                    if (isUniqueViolation(error)) {
                        throw new AlreadyAppliedError(`Episode ${episode} of ${franchise} season ${season} is already scored`);
                    }
                    throw error;
                }

                const rosters = await rostersOfSeason(tx, seasonId);
                const episodeResult = await tx.episodeResult.findUniqueOrThrow({ where: { seasonId_episode: { seasonId, episode } }, select: { id: true } });
                logger.debug('LeagueOps.Service.ts: weeklyUpdate() - loaded rosters to update', {rosterCount: rosters.length, franchise, season});

                const updated: Roster[] = [];
                for (const roster of rosters) {
                    // Points this user earned this week from the queens currently on their roster
                    const pointsEarnedThisWeek = roster.queens.reduce((total, queenName) => {
                        const score = weeklyQueenScores[queenName] || 0;
                        return total + score;
                    }, 0);

                    const newTotal = Math.max(0, roster.currentPoints + pointsEarnedThisWeek);
                    updated.push(await updateRoster(tx, roster.recordId, {
                        currentPoints: { set: newTotal },
                        pointUpdates: { push: pointsEarnedThisWeek },
                    }));
                    // Ledger row so this episode can be rescored later (#148): the queens the roster had then, by ID.
                    await tx.episodeRosterScore.create({
                        data: {
                            episodeResultId: episodeResult.id, rosterRecordId: roster.recordId, queenIds: roster.queenIds,
                            earned: pointsEarnedThisWeek, applied: newTotal - roster.currentPoints,
                            pointIndex: roster.pointUpdates.length,
                        },
                    });
                }

                if (eliminated.length > 0) {
                    await tx.queen.updateMany({
                        where: { seasonId, name: { in: eliminated } },
                        data: { status: QueenStatus.ELIMINATED },
                    });
                    logger.info('LeagueOps.Service.ts: weeklyUpdate() - marked queens as ELIMINATED in DB', { eliminated });
                }
                return updated;
            }, SCORING_TX_OPTIONS);

            logger.info(`LeagueOps.Service.ts: weeklyUpdate() - scored episode, updated ${results.length} records`, {franchise, season, episode});
            return results;

        } catch (error) {
          if (error instanceof AlreadyAppliedError) {
              logger.warn('LeagueOps.Service.ts: weeklyUpdate() - episode already scored, nothing written', {franchise, season, episode});
              throw error;
          }
          if (error instanceof Error && error.message === 'UNKNOWN_QUEEN') {
              logger.warn('LeagueOps.Service.ts: weeklyUpdate() - a result names a queen not in this season, nothing written', {franchise, season, episode});
              throw error;
          }
          logger.error(`LeagueOps.Service.ts: weeklyUpdate() - transaction failed`, {franchise, season, error});
          return null;
        }
};

// Doc: The names of the queens in a season's bracket (Queen.bracketId, #117), or null when the bracket doesn't exist.
const bracketQueenNames = async (db: Prisma.TransactionClient | typeof prisma, franchise: string, season: number, bracketName: BracketName): Promise<Set<string> | null> => {
    const bracket = await db.bracket.findFirst({
        where: { ...seasonWhere(franchise, season), bracketName },
        select: { queens: { select: { name: true } } },
    });
    return bracket ? new Set(bracket.queens.map(q => q.name)) : null;
};

// Doc: Keeps only the queens in the named bracket in a score map, in place. Returns false if the bracket doesn't exist.
const applyBracketFilter = async (
    scores: Record<string, number>, franchise: string, season: number, bracketName: BracketName,
    db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<boolean> => {
    const bracketQueens = await bracketQueenNames(db, franchise, season, bracketName);
    if (!bracketQueens) return false;
    for (const queen of Object.keys(scores)) {
        if (!bracketQueens.has(queen)) delete scores[queen];
    }
    logger.debug('LeagueOps.Service.ts: applyBracketFilter() - applied bracket filter', {bracketName, bracketQueens: bracketQueens.size});
    return true;
};

// Doc: A roster as scoring reads it: the API view plus its queens' IDs, in roster order.
type ScoringRoster = Roster & { queenIds: number[] };

const scoringRosterInclude = {
    ...rosterInclude,
    queens: { select: { queenId: true, queen: { select: { name: true } } }, orderBy: { position: 'asc' } },
} satisfies Prisma.RosterInclude;

const toScoringRoster = (row: Prisma.RosterGetPayload<{ include: typeof scoringRosterInclude }>): ScoringRoster => ({
    ...toRoster(row),
    queenIds: row.queens.map(q => q.queenId),
});

// Doc: Every live roster of a season, oldest first, for scoring.
const rostersOfSeason = async (db: Prisma.TransactionClient | typeof prisma, seasonId: number): Promise<ScoringRoster[]> =>
    (await db.roster.findMany({ where: { league: { seasonId } }, include: scoringRosterInclude, orderBy: { recordId: 'asc' } })).map(toScoringRoster);

// Doc: Updates one roster's points and returns its API view.
const updateRoster = async (db: Prisma.TransactionClient | typeof prisma, recordId: number, data: Prisma.RosterUpdateInput): Promise<Roster> =>
    toRoster(await db.roster.update({ where: { recordId }, data, include: rosterInclude }));

// Doc: EpisodeResultQueen rows for an episode's results, keeping each list's order. Throws 'UNKNOWN_QUEEN'.
const episodeQueenRows = async (db: Prisma.TransactionClient, seasonId: number, results: EpisodeResultQueens) => {
    const roles = Object.entries(EPISODE_ROLE_FIELDS) as [EpisodeRole, keyof EpisodeResultQueens][];
    const ids = await queenIdMap(db, seasonId, roles.flatMap(([, field]) => results[field]));
    const rows: { queenId: number; role: EpisodeRole; position: number }[] = [];
    for (const [role, field] of roles) {
        // Doc: A name listed twice under one role counts once, as it did when the lists were arrays.
        const names = [...new Set(results[field])];
        names.forEach((name, i) => {
            const queenId = ids.get(name);
            if (queenId === undefined) throw new Error('UNKNOWN_QUEEN');
            rows.push({ queenId, role, position: i + 1 });
        });
    }
    return rows;
};

// Doc: The bracket's ID for an episode result, null without a bracket name. A name the season lacks is stored as null.
const bracketIdFor = async (db: Prisma.TransactionClient, seasonId: number, bracketName?: BracketName): Promise<number | null> => {
    if (!bracketName) return null;
    const bracket = await db.bracket.findUnique({ where: { seasonId_bracketName: { seasonId, bracketName } }, select: { bracketId: true } });
    return bracket?.bracketId ?? null;
};

// Doc: Corrected results for one episode, the same fields weeklyUpdate takes.
export type EpisodeResultsInput = {
    maxiWinner: string[]; isSnatchGame: boolean; miniWinner: string[]; topQueens: string[];
    safeQueens: string[]; bottomQueens: string[]; lipSyncWinner: string[]; eliminated: string[];
    bracketName?: BracketName;
};

// Doc: Rescores an episode that weeklyUpdate already scored, from corrected results (#148). In one transaction:
// Doc: 1. Locks the episode's EpisodeResult row, so two rescores of one episode run one after the other.
// Doc:    weeklyUpdate for the same episode is refused with 409 by its unique key either way.
// Doc: 2. For every roster in the episode's EpisodeRosterScore ledger: removes the points the first scoring applied,
// Doc:    scores the corrected results against the queens that roster had then, and fixes the same pointUpdates entry
// Doc:    (survey points merged into that entry stay). Rosters deleted since then are skipped.
// Doc: 3. Queens the old results eliminated but the corrected ones don't go back to ACTIVE; newly eliminated queens become ELIMINATED.
// Doc: 4. Saves the corrected results on the EpisodeResult row and sets rescoredAt.
// Doc: The result equals a first-time scoring of the corrected results, except where the 0 floor applied to a later episode.
// Doc: Throws EpisodeNotScoredError (no EpisodeResult) or RescoreUnavailableError (scored before #148). Nothing is written then.
// Doc: Returns: Promise<Roster[]> - the rosters it changed
export const rescoreEpisode = async (franchise: string, season: number, episode: number, input: EpisodeResultsInput): Promise<Roster[]> => {
    logger.info('LeagueOps.Service.ts: rescoreEpisode() - rescoring episode', {franchise, season, episode, maxiWinner: input.maxiWinner, eliminated: input.eliminated, bracketName: input.bracketName});
    const scores = weeklyUpdateObjectHelper(input.maxiWinner, input.isSnatchGame, input.miniWinner, input.topQueens,
        input.safeQueens, input.bottomQueens, input.lipSyncWinner, input.eliminated);

    return prisma.$transaction(async (tx) => {
        const seasonId = await findSeasonId(tx, franchise, season);
        const locked = seasonId === null ? [] : await tx.$queryRaw<{ id: number }[]>`
            SELECT "id" FROM "EpisodeResult"
            WHERE "seasonId" = ${seasonId} AND "episode" = ${episode}
            FOR UPDATE`;
        if (seasonId === null || locked.length === 0) {
            throw new EpisodeNotScoredError(`Episode ${episode} of ${franchise} season ${season} has not been scored`);
        }
        const episodeResultId = locked[0].id;
        const ledger = await tx.episodeRosterScore.findMany({ where: { episodeResultId } });
        if (ledger.length === 0) {
            throw new RescoreUnavailableError(`Episode ${episode} of ${franchise} season ${season} was scored before rescoring was supported, so it can't be rescored`);
        }
        if (input.bracketName && !(await applyBracketFilter(scores, franchise, season, input.bracketName, tx))) {
            throw new EpisodeNotScoredError(`Bracket ${input.bracketName} not found for ${franchise} season ${season}`);
        }
        const queenRows = await episodeQueenRows(tx, seasonId, input);
        const previouslyEliminated = (await tx.episodeResultQueen.findMany({
            where: { episodeResultId, role: EpisodeRole.ELIMINATED },
            select: { queen: { select: { name: true } } },
        })).map(q => q.queen.name);
        const names = new Map((await tx.queen.findMany({ where: { seasonId }, select: { queenId: true, name: true } })).map(q => [q.queenId, q.name]));

        const updated: Roster[] = [];
        for (const entry of ledger) {
            const roster = await tx.roster.findUnique({ where: { recordId: entry.rosterRecordId } });
            if (!roster) {
                logger.warn('LeagueOps.Service.ts: rescoreEpisode() - roster no longer exists, skipping', {rosterRecordId: entry.rosterRecordId});
                continue;
            }
            const earned = entry.queenIds.reduce((total, queenId) => total + (scores[names.get(queenId) ?? ''] || 0), 0);
            const base = roster.currentPoints - entry.applied;
            const newTotal = Math.max(0, base + earned);
            const pointUpdates = [...roster.pointUpdates];
            if (entry.pointIndex < pointUpdates.length) {
                pointUpdates[entry.pointIndex] += earned - entry.earned;
            }
            updated.push(await updateRoster(tx, roster.recordId, { currentPoints: { set: newTotal }, pointUpdates: { set: pointUpdates } }));
            await tx.episodeRosterScore.update({
                where: { id: entry.id },
                data: { earned, applied: newTotal - base },
            });
        }

        const newlyEliminated = new Set(input.eliminated);
        const restored = previouslyEliminated.filter(q => !newlyEliminated.has(q));
        if (restored.length > 0) {
            await tx.queen.updateMany({
                where: { seasonId, name: { in: restored }, status: QueenStatus.ELIMINATED },
                data: { status: QueenStatus.ACTIVE },
            });
        }
        if (input.eliminated.length > 0) {
            await tx.queen.updateMany({
                where: { seasonId, name: { in: input.eliminated } },
                data: { status: QueenStatus.ELIMINATED },
            });
        }

        await tx.episodeResultQueen.deleteMany({ where: { episodeResultId } });
        await tx.episodeResult.update({
            where: { id: episodeResultId },
            data: {
                isSnatchGame: input.isSnatchGame,
                bracketId: await bracketIdFor(tx, seasonId, input.bracketName),
                rescoredAt: new Date(),
                queens: { create: queenRows },
            },
        });
        logger.info('LeagueOps.Service.ts: rescoreEpisode() - rescored episode', {franchise, season, episode, rosters: updated.length, restoredQueens: restored});
        return updated;
    }, SCORING_TX_OPTIONS);
};

// Doc: Helper function that calculates bonus/penalty points from weekly survey results.
// Doc: Args: toots (string[]) - Queens with good runways, boots (string[]) - Queens with bad runways, iconicQueens (string[]) - Queens with iconic moments, cringeQueens (string[]) - Queens with cringe moments, queenOfTheWeek (string[]) - Queen(s) of the week
// Doc: Returns: Record<string, number> - Object mapping queen names to their point adjustments
const weeklySurveyObjectHelper = (toots: string[], boots: string[], iconicQueens: string[], cringeQueens: string[], queenOfTheWeek: string[]) => {
    logger.debug('LeagueOps.Service.ts: weeklySurveyObjectHelper() - building survey score map', {toots, boots, iconicQueens, cringeQueens, queenOfTheWeek});
    let update: Record<string, number> = {};

    toots.forEach(q => update[q] = PointManipulation.GOOD_RUNWAY);
    boots.forEach(q => update[q] = PointManipulation.BAD_RUNWAY);

    iconicQueens.forEach(
        q => {
            if (q in update) {
                update[q] += PointManipulation.ICONIC_MOMENT;
            }
            else {
                update[q] = PointManipulation.ICONIC_MOMENT;
            }
        }
    ); // iconicQueens //

    cringeQueens.forEach(q => {
        if(q in update) {
            update[q] += PointManipulation.CRINGE_MOMENT;
        }
        else {
            update[q] = PointManipulation.CRINGE_MOMENT;
        }
    }); // cringeQueens //

    queenOfTheWeek.forEach(q=> {
        if(q in update) {
            update[q] += WeeklyBonusPoints.LEAGUE_QUEEN_OF_WEEK;
        } else {
            update[q] = WeeklyBonusPoints.LEAGUE_QUEEN_OF_WEEK;
        }
    }); // queenOfTheWeek //
    logger.debug('LeagueOps.Service.ts: weeklySurveyObjectHelper() - survey score map built', {scoredQueens: Object.keys(update).length});
    return update;
};

// Doc: Processes weekly survey results and updates all rosters' points based on bonus/penalty categories.
// Doc: Args: franchise, season, episode - identify the episode; toots, boots, iconicQueens, cringeQueens, queenOfTheWeek - survey results
// Doc: Returns: Promise<Roster[] | null> - Array of updated roster records or null on failure
// Doc: Throws AlreadyAppliedError if this episode's survey was already applied; nothing is written then (#147).
export const weeklySurvey = async (franchise: string, season: number, episode: number, toots: string[], boots: string[], iconicQueens: string[], cringeQueens: string[], queenOfTheWeek: string[], bracketName?: BracketName) => {
    logger.info('LeagueOps.Service.ts: weeklySurvey() - processing weekly survey results', {franchise, season, episode, tootCount: toots.length, bootCount: boots.length, queenOfTheWeek});
    //1. Do point adjustments //
    let weeklySurveyUpdate = weeklySurveyObjectHelper(toots, boots, iconicQueens, cringeQueens, queenOfTheWeek);
    if(!weeklySurveyUpdate) {
        logger.error('LeagueOps.Service.ts: weeklySurveyUpdate cant be null');
        return null;
    }

    // Apply bracket filter when bracketName is supplied
    if (bracketName && !(await applyBracketFilter(weeklySurveyUpdate, franchise, season, bracketName))) {
        logger.error('LeagueOps.Service.ts: weeklySurvey() - bracket not found', {franchise, season, bracketName});
        return null;
    }

    //2. Record the survey and update rosters in one transaction (#147). Creating the WeeklySurveyResult
    //   row first claims the episode, so a second or concurrent call fails with P2002 and writes nothing.
    try {
        const results = await prisma.$transaction(async (tx) => {
            const seasonId = await seasonIdFor(tx, franchise, season);
            try {
                await tx.weeklySurveyResult.create({ data: { seasonId, episode } });
            } catch (error) {
                if (isUniqueViolation(error)) {
                    throw new AlreadyAppliedError(`The weekly survey for episode ${episode} of ${franchise} season ${season} is already applied`);
                }
                throw error;
            }

            const rosters = await rostersOfSeason(tx, seasonId);
            logger.debug('LeagueOps.Service.ts: weeklySurvey() - loaded rosters for survey update', {rosterCount: rosters.length});

            const updated: Roster[] = [];
            for (const roster of rosters) {
                const pointsEarnedThisWeek = roster.queens.reduce((total, queenName) => {
                    return total + (weeklySurveyUpdate[queenName] || 0);
                }, 0);
                updated.push(await buildMergedPointUpdate(roster, pointsEarnedThisWeek, tx));
            }
            return updated;
        }, SCORING_TX_OPTIONS);

        logger.info(`LeagueOps.Service.ts: Just updated ${results.length} records`, {info: "weeklySurvey log", franchise, season, episode});
        return results;

    } catch (error) {
        if (error instanceof AlreadyAppliedError) {
            logger.warn('LeagueOps.Service.ts: weeklySurvey() - survey already applied, nothing written', {franchise, season, episode});
            throw error;
        }
        logger.error('LeagueOps.Service.ts: Failed to update points for weeklySurvey(): ', {error: error});
    }

    return null;
};

// Doc: True when a registration sent no queens: queens is absent (undefined) or an empty array.
// Doc: Any other value, including a non-array such as "Shea" or null, counts as sending queens.
export const isQueensAbsentOrEmpty = (queens: unknown): boolean =>
    queens === undefined || (Array.isArray(queens) && queens.length === 0);

// Doc: Checks an OPEN-mode queen pick against the league's maxQueensPerTeam, which is the exact number to pick (#56).
// Doc: Regular season: exactly queensPerTeam distinct queens, each a queen of that franchise and season. Bracket season: exactly queensPerTeam from every bracket,
// Doc: and no queen outside the brackets (so the total is queensPerTeam × bracket count).
// Doc: Returns: Promise<string | null> - an error message, or null when the pick is valid
export const validateQueenSelection = async (franchise: string, season: number, queensPerTeam: number, queens: unknown): Promise<string | null> => {
    if (!Array.isArray(queens) || !queens.every(q => typeof q === 'string' && q.trim() !== '')) {
        return 'queens must be a list of queen names';
    }
    if (new Set(queens).size !== queens.length) {
        return 'Each queen can only be picked once';
    }

    const activeSeason = await prisma.activeSeasons.findFirst({ where: { franchise, season } });
    if (!activeSeason?.isUsingBrackets) {
        if (queens.length !== queensPerTeam) {
            return `Must select exactly ${queensPerTeam} queens (selected ${queens.length})`;
        }
        // Doc: Every name must be a queen of this franchise and season, or any made-up name would be accepted.
        const found = activeSeason
            ? await prisma.queen.findMany({ where: { seasonId: activeSeason.seasonId, name: { in: queens } }, select: { name: true } })
            : [];
        const known = new Set(found.map(q => q.name));
        const unknown = queens.filter(q => !known.has(q));
        if (unknown.length > 0) {
            return `Unknown queen(s) for ${franchise} season ${season}: ${unknown.join(', ')}`;
        }
        return null;
    }

    const brackets = await prisma.bracket.findMany({
        where: { seasonId: activeSeason.seasonId },
        include: { queens: { select: { name: true } } },
        orderBy: { bracketName: 'asc' },
    });
    for (const bracket of brackets) {
        const names = new Set(bracket.queens.map(q => q.name));
        const count = queens.filter(q => names.has(q)).length;
        if (count !== queensPerTeam) {
            return `Must select exactly ${queensPerTeam} queens from Bracket ${bracket.bracketName} (selected ${count})`;
        }
    }
    if (queens.length !== queensPerTeam * brackets.length) {
        return 'Every queen must come from one of the brackets';
    }
    return null;
};

// Doc: Validates the queens sent with a registration (create, direct join, join request or approval) for this league's mode.
// Doc: MANUAL: the owner assigns queens, so anything other than absent or [] is an error; count rules are skipped.
// Doc: OPEN: delegates to validateQueenSelection with the league's maxQueensPerTeam.
// Doc: Returns: Promise<string | null> - an error message, or null when the queens are valid
export const validateRegistrationQueens = async (
    league: Pick<League, 'franchise' | 'season' | 'maxQueensPerTeam' | 'queenSelectionMode'>, queens: unknown
): Promise<string | null> => {
    if (league.queenSelectionMode === QueenSelectionMode.MANUAL) {
        return isQueensAbsentOrEmpty(queens) ? null : "This league's owner assigns queens, so registration must not include any";
    }
    return validateQueenSelection(league.franchise, league.season, league.maxQueensPerTeam, queens);
};

// Doc: Adds a user to a league and creates their roster if there's space and they're not already a member.
// Doc: Args: email (string) - User email, teamName (string) - Team name, league (League) - League object to join, queens (Array<string>) - Selected queens, franchise (string) - Franchise name, season (number) - Season number,
// Doc: client (Prisma.TransactionClient | typeof prisma) - optional Prisma client to run these writes against; defaults to the
// Doc: global prisma client, but callers that need this to participate in a larger transaction (e.g. approveJoinRequest below) can pass their `tx`.
// Doc: For a MANUAL league the roster always starts with queens: [] (this also covers approveJoinRequest).
// Doc: Throws 'UNKNOWN_QUEEN' for a queen not in the league's season and 'USER_NOT_FOUND' for an email with no account (#117).
// Doc: Returns: Promise<Roster | null> - The created roster record or null if user already in league or league is full
export const addUserToLeague = async (
    rawEmail: string, teamName: string, league: League, queens: Array<string>, _franchise: string, _season: number,
    client: Prisma.TransactionClient | typeof prisma = prisma
): Promise<Roster | null> => {
    const email = normalizeEmail(rawEmail);
    logger.debug('leagueOps.service.ts: addUserToLeague: ', {email: email, name: league.id});

    // 1. Check to see if user is already registered for this league.
    const isAlreadyInLeague: boolean = league.users.includes(email);

    if(!isAlreadyInLeague) {
        logger.debug('leagueOps.Service.ts: User is not already in the league',{});
        // 2. check the member count, make sure that adding this user won't go over maximum
        if ((league.users.length + 1) <= league.maxPlayers) {
            const userId = await userIdFor(client, email);
            const queenIds = league.queenSelectionMode === QueenSelectionMode.MANUAL
                ? []
                : await queenIdsFor(client, league.seasonId, queens);
            // 3. Add the LeagueMember row (#117)
            logger.debug('leagueOps.Service.ts: adding user to the league', {});
            await client.leagueMember.create({ data: { leagueId: league.id, userId } });

            // 4. Make a new record in the Roster Table
            return toRoster(await client.roster.create({
                data: {
                    leagueId: league.id,
                    userId,
                    teamName: teamName,
                    currentPoints: 0,
                    queens: { create: queenPicks(queenIds) },
                },
                include: rosterInclude,
            }));
        } else {
            logger.error('leagueOps.Service.ts: not enough room to add the player');
            return null;
        }
    }
    else {
        logger.error(`leagueOps.Service.ts: user ${email} already in users of ${league.leagueName}`);
        return null;
    }
};

// Doc: Removes a member from a league and deletes their roster for it. Both writes run in one transaction,
// Doc: so a removed member can't keep a scoring roster. The roster's points are deleted with it, not
// Doc: archived (decided in #119): RosterHistory holds archived seasons only, and nothing shows a removed
// Doc: member's points. Only the league owner may remove members, and the owner can't remove themselves.
// Doc: Args: email (string) - member to remove, league (League) - the league, requestingEmail (string) - the caller, from req.user
// Doc: Throws: 'NOT_OWNER' | 'CANNOT_REMOVE_OWNER' | 'NOT_A_MEMBER'
// Doc: Returns: Promise<{ email: string, deletedRosters: number }>
export const removeUserFromLeague = async (rawEmail: string, league: League, rawRequestingEmail: string) => {
    const email = normalizeEmail(rawEmail);
    const requestingEmail = normalizeEmail(rawRequestingEmail);
    logger.info('LeagueOps.Service.ts: removeUserFromLeague() - attempting to remove user', {email, leagueName: league.leagueName, requestingEmail});

    if (league.owner !== requestingEmail) {
        logger.error('LeagueOps.Service.ts: removeUserFromLeague() - requester is not the owner', {requestingEmail, owner: league.owner});
        throw new Error('NOT_OWNER');
    }
    if (email === league.owner) {
        logger.error('LeagueOps.Service.ts: removeUserFromLeague() - owner tried to remove themselves', {email, leagueName: league.leagueName});
        throw new Error('CANNOT_REMOVE_OWNER');
    }

    const deletedRosters = await prisma.$transaction(async (tx) => {
        // Doc: Delete inside the transaction, so a join that landed after the caller loaded the league isn't undone.
        // Doc: The roster goes with the LeagueMember row by cascade (#117).
        const userWhere = { leagueId: league.id, user: { email } };
        const rosters = await tx.roster.count({ where: userWhere });
        const { count } = await tx.leagueMember.deleteMany({ where: userWhere });
        if (count === 0) {
            throw new Error('NOT_A_MEMBER');
        }
        return rosters;
    }).catch((error: unknown) => {
        if (error instanceof Error && error.message === 'NOT_A_MEMBER') {
            logger.error('LeagueOps.Service.ts: removeUserFromLeague() - user not found in league users array', {email, leagueName: league.leagueName});
        }
        throw error;
    });

    logger.info('LeagueOps.Service.ts: removeUserFromLeague() - user and roster removed', {email, leagueName: league.leagueName, deletedRosters});
    return { email, deletedRosters };
};

// Doc: Season statuses in which an owner may delete their league (#163). INACTIVE seasons are archived,
// Doc: and their standings are the season's record, so they stay out of reach.
export const OWNER_DELETABLE_SEASON_STATUSES: ActivityStatus[] = [ActivityStatus.UPCOMING, ActivityStatus.ACTIVE];

// Doc: Deletes a league for its owner (#163): the League row plus its members, rosters and join requests (by
// Doc: cascade, #117), in one transaction (league.service.ts's deleteLeague()). Nothing is archived and members aren't notified.
// Doc: Args: rawRequestingEmail (string) - the caller, from req.user; key (LeagueKey) - the league
// Doc: Throws: 'LEAGUE_NOT_FOUND' | 'NOT_OWNER' | 'SEASON_NOT_OPEN' (the season isn't UPCOMING or ACTIVE)
// Doc: Returns: Promise<{ deletedRosters: number, deletedJoinRequests: number }>
export const deleteLeagueAsOwner = async (rawRequestingEmail: string, key: LeagueKey) => {
    const requestingEmail = normalizeEmail(rawRequestingEmail);
    const { leagueName, franchise, season } = key;
    logger.info('LeagueOps.Service.ts: deleteLeagueAsOwner() - attempting delete', {leagueName, franchise, season, requestingEmail});

    const league = await getLeague(leagueName, franchise, season);
    if (!league) throw new Error('LEAGUE_NOT_FOUND');
    if (league.owner !== requestingEmail) {
        logger.error('LeagueOps.Service.ts: deleteLeagueAsOwner() - requester is not the owner', {requestingEmail, owner: league.owner});
        throw new Error('NOT_OWNER');
    }
    const seasonRecord = await getSeasonRecord(franchise, season);
    if (!seasonRecord || !OWNER_DELETABLE_SEASON_STATUSES.includes(seasonRecord.activityStatus)) {
        logger.error('LeagueOps.Service.ts: deleteLeagueAsOwner() - season is not UPCOMING or ACTIVE', {franchise, season, status: seasonRecord?.activityStatus});
        throw new Error('SEASON_NOT_OPEN');
    }

    const result = await deleteLeague(leagueName, franchise, season);
    if (!result) throw new Error('LEAGUE_NOT_FOUND');
    return { deletedRosters: result.deletedRosters, deletedJoinRequests: result.deletedJoinRequests };
};

// Doc: Replaces one member's queens in a MANUAL league. Only the league owner may call it.
// Doc: Args: rawRequestingEmail (string) - caller from the JWT, key (LeagueKey) - leagueName, franchise, season (#116), rawUsername (string) - member whose roster changes,
// Doc: queens (string[]) - the full new list ([] clears the roster)
// Doc: Only the roster's queens (RosterQueen rows) are written: currentPoints and pointUpdates are kept. maxQueensPerTeam and bracket rules are not enforced.
// Doc: Queens are exclusive within the league: the League row is locked FOR UPDATE inside the transaction, so concurrent
// Doc: assignments in one league run one after another and the conflict check sees the earlier commit.
// Doc: Throws: LEAGUE_NOT_FOUND, NOT_OWNER, NOT_MANUAL_LEAGUE, UNKNOWN_QUEEN, ROSTER_NOT_FOUND, QUEEN_TAKEN
// Doc: Returns: Promise<Roster> - the updated roster
export const assignQueens = async (rawRequestingEmail: string, key: LeagueKey, rawUsername: string, queens: string[]): Promise<Roster> => {
    const { leagueName, franchise, season } = key;
    const requestingEmail = normalizeEmail(rawRequestingEmail);
    const username = normalizeEmail(rawUsername);
    logger.info('LeagueOps.Service.ts: assignQueens() - assigning queens', {leagueName, franchise, season, username, requestingEmail, queenCount: queens.length});

    const league = await getLeague(leagueName, franchise, season);
    if (!league) {
        logger.error('LeagueOps.Service.ts: assignQueens() - league not found', {leagueName});
        throw new Error('LEAGUE_NOT_FOUND');
    }
    if (league.owner !== requestingEmail) {
        logger.error('LeagueOps.Service.ts: assignQueens() - requester is not the owner', {requestingEmail, owner: league.owner});
        throw new Error('NOT_OWNER');
    }
    if (league.queenSelectionMode !== QueenSelectionMode.MANUAL) {
        logger.error('LeagueOps.Service.ts: assignQueens() - league is not a Manual league', {leagueName, queenSelectionMode: league.queenSelectionMode});
        throw new Error('NOT_MANUAL_LEAGUE');
    }

    let queenIds: number[];
    try {
        queenIds = await queenIdsFor(prisma, league.seasonId, queens);
    } catch (error) {
        logger.error('LeagueOps.Service.ts: assignQueens() - queen not in this franchise and season', {leagueName, queens});
        throw error;
    }

    const updated = await prisma.$transaction(async (tx) => {
        // Doc: Lock the league row so concurrent assignments in this league are serialized.
        await tx.$queryRaw`SELECT "id" FROM "League" WHERE "id" = ${league.id} FOR UPDATE`;
        const roster = await tx.roster.findFirst({ where: { leagueId: league.id, user: { email: username } } });
        if (!roster) {
            logger.error('LeagueOps.Service.ts: assignQueens() - member has no roster in this league', {leagueName, username});
            throw new Error('ROSTER_NOT_FOUND');
        }
        if (queenIds.length > 0) {
            const conflict = await tx.rosterQueen.findFirst({
                where: { queenId: { in: queenIds }, roster: { leagueId: league.id, recordId: { not: roster.recordId } } },
            });
            if (conflict) {
                logger.error('LeagueOps.Service.ts: assignQueens() - a queen is already on another team', {leagueName, username, conflictRecordId: conflict.rosterId});
                throw new Error('QUEEN_TAKEN');
            }
        }
        await tx.rosterQueen.deleteMany({ where: { rosterId: roster.recordId } });
        return updateRoster(tx, roster.recordId, { queens: { create: queenPicks(queenIds) } });
    });

    logger.info('LeagueOps.Service.ts: assignQueens() - queens assigned', {leagueName, username, queenCount: queens.length});
    return updated;
};

// Doc: Creates a pending request for a user to join a league, instead of granting membership
// Doc: immediately (that instant-join behavior lives in addUserToLeague above and is still used
// Doc: once a request is approved). Validates the same preconditions addUserToLeague enforces
// Doc: (not already a member, league not full, free-tier limit) plus a new check: no existing
// Doc: PENDING request for this (leagueName, requester) pair — a prior DENIED request does not block
// Doc: re-requesting. On success, notifies the league owner with a JOIN_REQUEST_RECEIVED notification
// Doc: carrying the new request's id so the frontend can render Approve/Deny actions.
// Doc: Args: email (string) - requester's email, teamName (string), queens (string[]) - selections captured at request time so they're ready to use on approval,
// Doc: league (League) - the league being requested, franchise (string), season (number)
// Doc: Throws: 'ALREADY_MEMBER' | 'LEAGUE_FULL' | 'PENDING_REQUEST_EXISTS'
// Doc: SUBSCRIPTION-SHELVED: see #159. The free-tier check and its 'FREE_TIER_LEAGUE_LIMIT' throw are commented out below.
// Doc: Returns: Promise<LeagueJoinRequest> - the created PENDING request
export const createJoinRequest = async (rawEmail: string, teamName: string, queens: Array<string>, league: League, _franchise: string, _season: number): Promise<LeagueJoinRequest> => {
    const email = normalizeEmail(rawEmail);
    logger.info('LeagueOps.Service.ts: createJoinRequest() - request received', {email, leagueName: league.leagueName});

    if (league.users.includes(email)) {
        logger.error('LeagueOps.Service.ts: createJoinRequest() - user already in league', {email, leagueName: league.leagueName});
        throw new Error('ALREADY_MEMBER');
    }

    if ((league.users.length + 1) > league.maxPlayers) {
        logger.error('LeagueOps.Service.ts: createJoinRequest() - league is full', {leagueName: league.leagueName});
        throw new Error('LEAGUE_FULL');
    }

    // SUBSCRIPTION-SHELVED: see #159
    // if (await isOverFreeLeagueLimit(email)) {
    //     logger.error('LeagueOps.Service.ts: createJoinRequest() - user is over the free-tier league limit', {email});
    //     throw new Error('FREE_TIER_LEAGUE_LIMIT');
    // }

    const existingPending = await prisma.leagueJoinRequest.findFirst({
        where: { leagueId: league.id, requesterUser: { email }, status: JoinRequestStatus.PENDING },
    });
    if (existingPending) {
        logger.error('LeagueOps.Service.ts: createJoinRequest() - a pending request already exists', {email, leagueName: league.leagueName});
        throw new Error('PENDING_REQUEST_EXISTS');
    }

    const requesterId = await userIdFor(prisma, email);
    const queenIds = league.queenSelectionMode === QueenSelectionMode.MANUAL ? [] : await queenIdsFor(prisma, league.seasonId, queens);
    const request = toJoinRequest(await prisma.leagueJoinRequest.create({
        data: {
            leagueId: league.id,
            requesterId,
            teamName: teamName,
            status: JoinRequestStatus.PENDING,
            queens: { create: queenPicks(queenIds) },
        },
        include: joinRequestInclude,
    }));

    await notificationService.makeNewNotification(
        'SERVER', league.owner, `${email} has requested to join your league "${league.leagueName}"`,
        NotificationType.JOIN_REQUEST_RECEIVED, request.id,
    );

    logger.info('LeagueOps.Service.ts: createJoinRequest() - request created and owner notified', {requestId: request.id, leagueName: league.leagueName});
    return request;
};

// Doc: Approves a pending LeagueJoinRequest: re-validates capacity/free-tier limits (time has passed
// Doc: since the request was made), then reuses addUserToLeague's mutation (push email onto League.users,
// Doc: create the Roster with the request's teamName/queens) before marking the request APPROVED and
// Doc: notifying the requester. If capacity was exceeded in the meantime, throws without mutating anything.
// Doc: The status claim (`leagueJoinRequest.updateMany` guarded on status === PENDING) plus
// Doc: addUserToLeague's writes all run inside a single `prisma.$transaction` interactive transaction,
// Doc: so two concurrent approve calls for the same request can't both pass the PENDING check and
// Doc: both add the user / create duplicate rosters (TOCTOU fix). The notification is sent after the
// Doc: transaction commits so a notification failure never rolls back a successful approval.
// Doc: Args: requestId (number), requestingEmail (string) - must be the league's owner
// Doc: Throws: 'REQUEST_NOT_FOUND' | 'LEAGUE_NOT_FOUND' | 'NOT_OWNER' | 'REQUEST_NOT_PENDING' | 'LEAGUE_FULL'
// Doc: SUBSCRIPTION-SHELVED: see #159. The free-tier check and its 'FREE_TIER_LEAGUE_LIMIT' throw are commented out below.
// Doc: Returns: Promise<{request: LeagueJoinRequest, roster: Roster}>
export const approveJoinRequest = async (requestId: number, rawRequestingEmail: string) => {
    const requestingEmail = normalizeEmail(rawRequestingEmail);
    logger.info('LeagueOps.Service.ts: approveJoinRequest() - request received', {requestId, requestingEmail});

    const request = await findJoinRequest(requestId);
    if (!request) {
        logger.error('LeagueOps.Service.ts: approveJoinRequest() - request not found', {requestId});
        throw new Error('REQUEST_NOT_FOUND');
    }

    const league = await getLeagueById(request.leagueId);
    if (!league) {
        logger.error('LeagueOps.Service.ts: approveJoinRequest() - league not found', {requestId, leagueName: request.leagueName});
        throw new Error('LEAGUE_NOT_FOUND');
    }

    if (league.owner !== requestingEmail) {
        logger.error('LeagueOps.Service.ts: approveJoinRequest() - requester is not the owner', {requestingEmail, owner: league.owner});
        throw new Error('NOT_OWNER');
    }

    if (request.status !== JoinRequestStatus.PENDING) {
        logger.error('LeagueOps.Service.ts: approveJoinRequest() - request is not pending', {requestId, status: request.status});
        throw new Error('REQUEST_NOT_PENDING');
    }

    // Doc: Re-check an OPEN league's stored pick: requests made before #56 may not match the exact queen count.
    // Doc: MANUAL leagues are skipped: their roster starts empty whatever the request stored.
    const queenError = league.queenSelectionMode === QueenSelectionMode.OPEN
        ? await validateRegistrationQueens(league, request.queens)
        : null;
    if (queenError) {
        logger.error('LeagueOps.Service.ts: approveJoinRequest() - stored queens fail the league rules', {requestId, queenError});
        throw new Error('INVALID_QUEENS');
    }

    // SUBSCRIPTION-SHELVED: see #159
    // // Doc: Soft pre-check — isOverFreeLeagueLimit doesn't accept a transaction client, and this is a
    // // Doc: best-effort validation (not the source of truth against concurrent approvals; the atomic
    // // Doc: status claim inside the transaction below is).
    // if (await isOverFreeLeagueLimit(request.requester)) {
    //     logger.error('LeagueOps.Service.ts: approveJoinRequest() - requester is over the free-tier league limit', {requester: request.requester});
    //     throw new Error('FREE_TIER_LEAGUE_LIMIT');
    // }

    const { updatedRequest, roster } = await prisma.$transaction(async (tx) => {
        // Doc: Atomically claim the request — only succeeds if it's still PENDING, closing the race
        // Doc: window between the earlier findUnique check and this write.
        const claim = await tx.leagueJoinRequest.updateMany({
            where: { id: requestId, status: JoinRequestStatus.PENDING },
            data: { status: JoinRequestStatus.APPROVED },
        });
        if (claim.count === 0) {
            logger.error('LeagueOps.Service.ts: approveJoinRequest() - lost the race, request no longer pending', {requestId});
            throw new Error('REQUEST_NOT_PENDING');
        }

        const roster = await addUserToLeague(request.requester, request.teamName, league, request.queens, request.franchise, request.season, tx);
        if (!roster) {
            logger.error('LeagueOps.Service.ts: approveJoinRequest() - unable to add requester to league (full or already a member)', {requestId, leagueName: league.leagueName});
            throw new Error('LEAGUE_FULL');
        }

        const updatedRequest = toJoinRequest(await tx.leagueJoinRequest.findUniqueOrThrow({ where: { id: requestId }, include: joinRequestInclude }));
        return { updatedRequest, roster };
    });

    // Doc: Close the owner's "wants to join" notification, whichever route approved or denied the request.
    await notificationService.resolveJoinRequestNotifications(request.id);
    await notificationService.makeNewNotification(
        'SERVER', request.requester, `Your request to join "${league.leagueName}" has been approved!`,
        NotificationType.JOIN_REQUEST_APPROVED, request.id,
    );

    logger.info('LeagueOps.Service.ts: approveJoinRequest() - approved and requester notified', {requestId, leagueName: league.leagueName});
    return { request: updatedRequest, roster };
};

// Doc: Denies a pending LeagueJoinRequest. No membership side effects — just marks the request DENIED
// Doc: and notifies the requester. The requester may submit a new request later (only PENDING requests
// Doc: block duplicates, see createJoinRequest above). The status claim runs inside a `prisma.$transaction`
// Doc: (`leagueJoinRequest.updateMany` guarded on status === PENDING) so a concurrent approve/deny call
// Doc: for the same request can't also succeed (TOCTOU fix, mirrors approveJoinRequest above).
// Doc: Args: requestId (number), requestingEmail (string) - must be the league's owner
// Doc: Throws: 'REQUEST_NOT_FOUND' | 'LEAGUE_NOT_FOUND' | 'NOT_OWNER' | 'REQUEST_NOT_PENDING'
// Doc: Returns: Promise<LeagueJoinRequest> - the updated (DENIED) request
export const denyJoinRequest = async (requestId: number, rawRequestingEmail: string) => {
    const requestingEmail = normalizeEmail(rawRequestingEmail);
    logger.info('LeagueOps.Service.ts: denyJoinRequest() - request received', {requestId, requestingEmail});

    const request = await findJoinRequest(requestId);
    if (!request) {
        logger.error('LeagueOps.Service.ts: denyJoinRequest() - request not found', {requestId});
        throw new Error('REQUEST_NOT_FOUND');
    }

    const league = await getLeagueById(request.leagueId);
    if (!league) {
        logger.error('LeagueOps.Service.ts: denyJoinRequest() - league not found', {requestId, leagueName: request.leagueName});
        throw new Error('LEAGUE_NOT_FOUND');
    }

    if (league.owner !== requestingEmail) {
        logger.error('LeagueOps.Service.ts: denyJoinRequest() - requester is not the owner', {requestingEmail, owner: league.owner});
        throw new Error('NOT_OWNER');
    }

    if (request.status !== JoinRequestStatus.PENDING) {
        logger.error('LeagueOps.Service.ts: denyJoinRequest() - request is not pending', {requestId, status: request.status});
        throw new Error('REQUEST_NOT_PENDING');
    }

    const updatedRequest = await prisma.$transaction(async (tx) => {
        const claim = await tx.leagueJoinRequest.updateMany({
            where: { id: requestId, status: JoinRequestStatus.PENDING },
            data: { status: JoinRequestStatus.DENIED },
        });
        if (claim.count === 0) {
            logger.error('LeagueOps.Service.ts: denyJoinRequest() - lost the race, request no longer pending', {requestId});
            throw new Error('REQUEST_NOT_PENDING');
        }
        return toJoinRequest(await tx.leagueJoinRequest.findUniqueOrThrow({ where: { id: requestId }, include: joinRequestInclude }));
    });

    // Doc: Close the owner's "wants to join" notification, whichever route approved or denied the request.
    await notificationService.resolveJoinRequestNotifications(request.id);
    await notificationService.makeNewNotification(
        'SERVER', request.requester, `Your request to join "${league.leagueName}" has been denied.`,
        NotificationType.JOIN_REQUEST_DENIED, request.id,
    );

    logger.info('LeagueOps.Service.ts: denyJoinRequest() - denied and requester notified', {requestId, leagueName: league.leagueName});
    return updatedRequest;
};

// Doc: Returns all PENDING LeagueJoinRequest rows for leagues owned by the given email, used to
// Doc: hydrate the owner's view of outstanding requests (e.g. beyond just their notifications).
// Doc: Args: email (string) - the league owner's email
// Doc: Returns: Promise<LeagueJoinRequest[]>
export const getPendingJoinRequestsForOwner = async (rawEmail: string) => {
    const email = normalizeEmail(rawEmail);
    logger.debug('LeagueOps.Service.ts: getPendingJoinRequestsForOwner() - fetching pending requests', {email});

    const rows = await prisma.leagueJoinRequest.findMany({
        where: { status: JoinRequestStatus.PENDING, league: { ownerUser: { email } } },
        include: joinRequestInclude,
        orderBy: { createdAt: 'asc' },
    });
    return rows.map(toJoinRequest);
};

// Doc: A join request by id, as the API shows it, or null.
const findJoinRequest = async (id: number): Promise<LeagueJoinRequest | null> => {
    const row = await prisma.leagueJoinRequest.findUnique({ where: { id }, include: joinRequestInclude });
    return row ? toJoinRequest(row) : null;
};

// Doc: Sets the maxPlayers cap for a league, higher or lower (#158). The controller checks it isn't below the member count.
// Doc: Args: leagueId (number) - The league to update, newMaxPlayers (number) - The new maximum player count
// Doc: Returns: Promise<League> - The updated league record
export const increaseLeagueSize = async (leagueId: number, newMaxPlayers: number): Promise<League> => {
    logger.info('LeagueOps.Service.ts: increaseLeagueSize() - updating maxPlayers', {leagueId, newMaxPlayers});
    return toLeague(await prisma.league.update({
        where: { id: leagueId },
        data: { maxPlayers: newMaxPlayers },
        include: leagueInclude,
    }));
};

// Doc: Adds each roster owner's display name (null when unset or no account), with one user query (#169).
const withDisplayNames = async <T extends { username: string }>(rosters: T[]): Promise<(T & { displayName: string | null })[]> => {
    if (rosters.length === 0) return [];
    const emails = [...new Set(rosters.map(r => r.username))];
    const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { email: true, displayName: true } });
    const byEmail = new Map(users.map(u => [u.email, u.displayName]));
    return rosters.map(r => ({ ...r, displayName: byEmail.get(r.username) ?? null }));
};

// Doc: Returns all rosters of a league, each with its owner's displayName, to the league's owner, a member
// Doc: or an admin only (#169).
// Doc: Args: rawEmail (string) - the caller's email, key (LeagueKey) - the league's key (#116)
// Doc: Reads RosterHistory when the league is found in LeagueHistory (archived, see league.service.ts's
// Doc: archiveLeagueSeason()), else the live Roster table. Both carry the same field shape.
// Doc: Returns: Promise<RosterWithDisplayName[] | null> - null for an unknown league; [] for a league with no rosters
// Doc: Throws: Error('NOT_A_MEMBER') when the caller is not the owner, a member or an admin
export const getAllRostersByLeague = async (rawEmail: string, key: LeagueKey): Promise<RosterWithDisplayName[] | null> => {
    logger.debug('LeagueOps.Service.ts: getAllRostersByLeague() - fetching rosters for league', {...key});
    const liveRow = await prisma.league.findFirst({ where: leagueWhere(key), include: leagueInclude });
    const live = liveRow ? toLeague(liveRow) : null;
    const archived = live ? null : await prisma.leagueHistory.findFirst({
        where: leagueWhere(key),
        select: { owner: true, users: true, seasonId: true },
    });
    const found = live ?? archived;
    if (!found) return null;

    await assertCanViewLeague(rawEmail, found);

    const rosters: (Roster | ArchivedRoster)[] = live
        ? (await prisma.roster.findMany({ where: { leagueId: live.id }, include: rosterInclude, orderBy: { recordId: 'asc' } })).map(toRoster)
        : (await prisma.rosterHistory.findMany({
            where: { leagueName: key.leagueName, seasonId: archived!.seasonId },
            include: historyInclude,
        })).map(withSeason);
    return withDisplayNames<Roster | ArchivedRoster>(rosters);
};

// Doc: An archived roster as the API returns it: the RosterHistory row with franchise and season (#117).
type ArchivedRoster = ReturnType<typeof withSeason<Prisma.RosterHistoryGetPayload<{ include: typeof historyInclude }>>>;

// Doc: Queries the database for all roster records.
// Doc: Args: None
// Doc: Returns: Promise<Roster[]> - Array of all roster records
export const getAllRosters = async (): Promise<Roster[]> => {
    logger.debug('LeagueOps.Service.ts: getAllRosters() - fetching all roster records');
    return (await prisma.roster.findMany({ include: rosterInclude, orderBy: { recordId: 'asc' } })).map(toRoster);
};

// Doc: Queries the database for all rosters filtered by franchise and season.
// Doc: Args: franchise (string) - The franchise name, season (number) - The season number
// Doc: Returns: Promise<Roster[]> - Array of roster records matching franchise and season
export const getRostersByFranchiseAndLeague = async (franchise: string, season: number): Promise<Roster[]> => {
    logger.debug('LeagueOps.Service.ts: getRostersByFranchiseAndLeague() - fetching rosters', {franchise, season});
    const rows = await prisma.roster.findMany({
        where: { league: seasonWhere(franchise, season) },
        include: rosterInclude,
        orderBy: { recordId: 'asc' },
    });
    return rows.map(toRoster);
};

// Doc: Rosters for the cross-league Leaderboard of a franchise and season (#169). Never returns emails:
// Doc: each row drops username and carries the owner's displayName (null when unset) instead.
// Doc: Returns: Promise<LeaderboardRoster[]>
export const getLeaderboardRosters = async (franchise: string, season: number): Promise<LeaderboardRoster[]> => {
    const rosters = await withDisplayNames(await getRostersByFranchiseAndLeague(franchise, season));
    return rosters.map(({ username: _username, ...rest }) => rest);
};

// Doc: Creates or updates a FanSurvey record to open a survey window for an episode.
// Doc: Args: franchise, season, episode, startDate, endDate
// Doc: Returns: The upserted FanSurvey record
// Doc: runwayTheme is optional: when omitted, an existing row keeps its theme.
// Doc: In the same transaction it schedules the survey's scoring job (#111) for endDate. Reopening an unscored
// Doc: survey resets a WAITING, FAILED, NO_RESPONSES or CANCELLED job to WAITING with no attempts used; a
// Doc: RUNNING or DONE job, or a survey that's already scored, is left alone.
export const openFanSurvey = async (
    franchise: string, season: number, episode: number, startDate: Date, endDate: Date, runwayTheme?: string
) => {
    logger.info('LeagueOps.Service.ts: openFanSurvey() - opening survey', {franchise, season, episode, startDate, endDate, runwayTheme});
    const seasonId = await seasonIdFor(prisma, franchise, season);
    return toFanSurvey(await prisma.$transaction(async (tx) => {
        const survey = await tx.fanSurvey.upsert({
            where: { seasonId_episode: { seasonId, episode } },
            create: { seasonId, episode, startDate, endDate, runwayTheme },
            update: { startDate, endDate, ...(runwayTheme !== undefined && { runwayTheme }) },
            include: fanSurveyInclude,
        });
        if (!survey.computed) {
            await tx.surveyJob.upsert({
                where: { surveyId: survey.id },
                create: { surveyId: survey.id, status: 'WAITING', scheduledFor: endDate },
                update: {},
            });
            await tx.surveyJob.updateMany({
                where: { surveyId: survey.id, status: { notIn: ['RUNNING', 'DONE'] } },
                data: { status: 'WAITING', scheduledFor: endDate, attempts: 0, startedAt: null, finishedAt: null, error: null },
            });
        }
        return survey;
    }));
};

// Doc: Returns open FanSurvey records for the franchise/seasons the user currently participates in,
//      each decorated with a hasVoted flag indicating whether the user has already submitted.
export const getOpenSurveysForUser = async (rawEmail: string) => {
    const email = normalizeEmail(rawEmail);
    logger.info('LeagueOps.Service.ts: getOpenSurveysForUser() - fetching open surveys', {email});
    const now = new Date();

    const seasonIds = await seasonIdsOfUser(email);
    if (seasonIds.length === 0) return [];

    const openSurveys = await prisma.fanSurvey.findMany({
        where: {
            seasonId: { in: seasonIds },
            startDate: { lte: now },
            endDate:   { gte: now },
        },
        include: surveyWithVoteInclude(email),
        orderBy: { episode: 'desc' },
    });

    return openSurveys.map(withHasVoted);
};

// Doc: The seasons a user has a live roster in.
const seasonIdsOfUser = async (email: string): Promise<number[]> => {
    const leagues = await prisma.league.findMany({
        where: { rosters: { some: { user: { email } } } },
        select: { seasonId: true },
        distinct: ['seasonId'],
    });
    return leagues.map(l => l.seasonId);
};

const surveyWithVoteInclude = (email: string) => ({
    ...fanSurveyInclude,
    responses: { where: { submitter: { email } }, select: { id: true } },
}) satisfies Prisma.FanSurveyInclude;

const withHasVoted = (row: Prisma.FanSurveyGetPayload<{ include: ReturnType<typeof surveyWithVoteInclude> }>) => ({
    ...toFanSurvey(row),
    hasVoted: row.responses.length > 0,
});

// Doc: Returns all FanSurvey records (open + closed) for the user's franchise/seasons, each decorated with hasVoted.
export const getAllSurveysForUser = async (rawEmail: string) => {
    const email = normalizeEmail(rawEmail);
    logger.info('LeagueOps.Service.ts: getAllSurveysForUser() - fetching all surveys', {email});
    const now = new Date();

    const seasonIds = await seasonIdsOfUser(email);
    if (seasonIds.length === 0) return [];

    const surveys = await prisma.fanSurvey.findMany({
        where: {
            seasonId: { in: seasonIds },
            startDate: { lte: now },
        },
        include: surveyWithVoteInclude(email),
        orderBy: [{ seasonRecord: { season: 'desc' } }, { episode: 'desc' }],
    });

    return surveys.map(withHasVoted);
};

// Doc: Stores an individual fan survey response after verifying the survey is open and the user participates in that franchise/season.
// Doc: Throws 'SURVEY_NOT_FOUND', 'SURVEY_CLOSED', 'NOT_ELIGIBLE', 'UNKNOWN_QUEEN' (a vote for a queen not in the season,
// Doc: #117), or a Prisma P2002 for duplicate submissions.
export const submitFanSurvey = async (
    franchise: string, season: number, episode: number, rawSubmittedBy: string,
    queenOfTheWeek: string, bottomOfTheWeek: string, lipSyncWinner: string,
    bestDressed: string, worstDressed: string,
    iconicMoment: string | null = null, cringeMoment: string | null = null
) => {
    const submittedBy = normalizeEmail(rawSubmittedBy);
    logger.info('LeagueOps.Service.ts: submitFanSurvey() - storing fan survey response', {franchise, season, episode, submittedBy});

    const now = new Date();

    const seasonId = await findSeasonId(prisma, franchise, season);
    const survey = seasonId === null ? null : await prisma.fanSurvey.findUnique({
        where: { seasonId_episode: { seasonId, episode } },
    });
    if (!survey || seasonId === null) throw new Error('SURVEY_NOT_FOUND');
    if (now < survey.startDate || now > survey.endDate) throw new Error('SURVEY_CLOSED');

    const roster = await prisma.roster.findFirst({ where: { user: { email: submittedBy }, league: { seasonId } }, select: { userId: true } });
    if (!roster) throw new Error('NOT_ELIGIBLE');

    const votes = await voteRows<FanSurveyCategory, keyof FanSurveyVotes>(seasonId, FAN_SURVEY_FIELDS,
        { queenOfTheWeek, bottomOfTheWeek, lipSyncWinner, bestDressed, worstDressed, iconicMoment, cringeMoment });
    return toFanSurveyResponse(await prisma.fanSurveyData.create({
        data: { surveyId: survey.id, submittedById: roster.userId, votes: { create: votes } },
        include: fanSurveyResponseInclude,
    }));
};

// Doc: Builds the Prisma update op that increments currentPoints and merges pointsEarned into
//      the last entry of pointUpdates (survey points share an episode entry with episode points).
const buildMergedPointUpdate = (roster: Roster, pointsEarned: number, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<Roster> => {
    const pointUpdateArray = [...roster.pointUpdates];
    if (pointUpdateArray.length > 0) {
        pointUpdateArray[pointUpdateArray.length - 1] += pointsEarned;
    } else {
        pointUpdateArray.push(pointsEarned);
    }
    const newTotal = Math.max(0, roster.currentPoints + pointsEarned);
    return updateRoster(db, roster.recordId, {
        currentPoints: { set: newTotal },
        pointUpdates:  { set: pointUpdateArray },
    });
};

// Doc: Vote rows (category, queenId) from a response's named fields. Empty fields (null) get no row.
// Doc: Throws 'UNKNOWN_QUEEN' for a name not in the season (#117).
const voteRows = async <C extends string, F extends string>(
    seasonId: number, fields: Record<C, F>, values: Record<F, string | null>,
): Promise<{ category: C; queenId: number }[]> => {
    const entries = (Object.entries(fields) as [C, F][]).filter(([, field]) => values[field]);
    const ids = await queenIdMap(prisma, seasonId, entries.map(([, field]) => values[field]!));
    return entries.map(([category, field]) => {
        const queenId = ids.get(values[field]!);
        if (queenId === undefined) throw new Error('UNKNOWN_QUEEN');
        return { category, queenId };
    });
};

// Doc: Helper — counts votes per queen for a given field and returns all queens tied for the plurality.
// Doc: Empty votes (null, e.g. iconicMoment on a response from before #48) don't count; no votes at all returns [].
const tallyVotes = <T extends object>(responses: T[], field: keyof T & string): string[] => {
    const counts: Record<string, number> = {};
    responses.forEach(r => {
        const val: unknown = r[field];
        if (typeof val !== 'string' || !val) return;
        counts[val] = (counts[val] || 0) + 1;
    });
    if (Object.keys(counts).length === 0) return [];
    const maxVotes = Math.max(...Object.values(counts));
    return Object.entries(counts).filter(([, v]) => v === maxVotes).map(([k]) => k);
};

// Doc: Tallies all fan survey responses for an episode, finds the plurality winner(s) per category, and adjusts all roster points accordingly.
// Doc: Awards points to all tied queens in the event of a tie. Safe to call only once — guards via the computed flag on FanSurvey.
// Doc: Args: franchise, season, episode - identify the episode to compute
// Doc: Returns: Promise<FanSurveyComputeResult> - one typed result per outcome (#121). Database errors throw.
export const computeFanSurvey = async (franchise: string, season: number, episode: number, bracketName?: BracketName): Promise<FanSurveyComputeResult> => {
    logger.info('LeagueOps.Service.ts: computeFanSurvey() - tallying votes', {franchise, season, episode, bracketName});

    const seasonId = await findSeasonId(prisma, franchise, season);
    const survey = seasonId === null ? null : await prisma.fanSurvey.findUnique({
        where: { seasonId_episode: { seasonId, episode } },
    });
    if (survey?.computed) {
        logger.info('LeagueOps.Service.ts: computeFanSurvey() - already computed, skipping', {franchise, season, episode});
        return { status: 'already_computed' };
    }

    const responses = survey
        ? (await prisma.fanSurveyData.findMany({ where: { surveyId: survey.id }, include: { votes: fanSurveyResponseInclude.votes } }))
            .map(r => toFanSurveyVotes(r.votes))
        : [];
    if (responses.length === 0 || seasonId === null) {
        logger.error('LeagueOps.Service.ts: computeFanSurvey() - no responses found for episode', {franchise, season, episode});
        return { status: 'no_responses' };
    }

    // Tally each category — ties give points to all tied queens
    const queensOfWeek  = tallyVotes(responses, 'queenOfTheWeek');
    const bottomQueens  = tallyVotes(responses, 'bottomOfTheWeek');
    const lipSyncWins   = tallyVotes(responses, 'lipSyncWinner');
    const bestDressed   = tallyVotes(responses, 'bestDressed');
    const worstDressed  = tallyVotes(responses, 'worstDressed');
    const iconicQueens  = tallyVotes(responses, 'iconicMoment');
    const cringeQueens  = tallyVotes(responses, 'cringeMoment');

    logger.info('LeagueOps.Service.ts: computeFanSurvey() - vote results', {queensOfWeek, bottomQueens, lipSyncWins, bestDressed, worstDressed, iconicQueens, cringeQueens});

    // Build score map
    let scores: Record<string, number> = {};
    const addScore = (queens: string[], pts: number) =>
        queens.forEach(q => { scores[q] = (scores[q] || 0) + pts; });

    addScore(queensOfWeek, FanSurveyPoints.QUEEN_OF_WEEK);
    addScore(bottomQueens,  FanSurveyPoints.BOTTOM_OF_WEEK);
    addScore(lipSyncWins,   FanSurveyPoints.LIP_SYNC_WINNER);
    addScore(bestDressed,   FanSurveyPoints.BEST_DRESSED);
    addScore(worstDressed,  FanSurveyPoints.WORST_DRESSED);
    addScore(iconicQueens,  FanSurveyPoints.ICONIC_MOMENT);
    addScore(cringeQueens,  FanSurveyPoints.CRINGE_MOMENT);

    // Apply bracket filter when bracketName is supplied
    if (bracketName && !(await applyBracketFilter(scores, franchise, season, bracketName))) {
        logger.error('LeagueOps.Service.ts: computeFanSurvey() - bracket not found', {franchise, season, bracketName});
        return { status: 'bracket_not_found' };
    }

    // Claiming the survey (computed false -> true) and the roster updates commit in one transaction (#123), so
    // two callers (the scheduler on two server instances, or the scheduler and the manual route) can't both
    // score it: the second one's claim changes no row and it returns already_computed.
    const outcome = await prisma.$transaction(async (tx): Promise<FanSurveyComputeResult> => {
        if (survey) {
            const claimed = await tx.fanSurvey.updateMany({ where: { id: survey.id, computed: false }, data: { computed: true } });
            if (claimed.count === 0) return { status: 'already_computed' };
        }
        const rosters = await rostersOfSeason(tx, seasonId);
        if (rosters.length === 0) {
            // Throwing rolls the claim back, so the survey can be scored once rosters exist.
            throw new NoRostersSignal();
        }
        const results: Roster[] = [];
        for (const roster of rosters) {
            const pointsEarned = roster.queens.reduce((total, queenName) => total + (scores[queenName] || 0), 0);
            results.push(await buildMergedPointUpdate(roster, pointsEarned, tx));
        }
        return { status: 'computed', rosters: results };
    }, SCORING_TX_OPTIONS).catch((error: unknown) => {
        if (error instanceof NoRostersSignal) return { status: 'no_rosters' } as const;
        throw error;
    });

    if (outcome.status === 'computed') {
        logger.info(`LeagueOps.Service.ts: computeFanSurvey() - updated ${outcome.rosters.length} rosters and marked survey computed`, {franchise, season, episode});
    } else {
        logger.info('LeagueOps.Service.ts: computeFanSurvey() - nothing scored', {franchise, season, episode, status: outcome.status});
    }
    return outcome;
};

// Doc: Internal: rolls computeFanSurvey's transaction back when the season has no rosters.
class NoRostersSignal extends Error {}

// Doc: Stores one season finale survey response per user per season.
// Doc: Args: franchise, season, submittedBy, winner, runnerUp, missCongeniality, bestDressed, fanFavorite, tradeOfTheSeason, mostImproved
// Doc: Throws 'SEASON_NOT_FOUND', 'UNKNOWN_QUEEN' (#117), or a Prisma P2002 for a second response.
// Doc: Returns: Promise<SeasonFinaleResponse> - The created record
export const submitSeasonFinale = async (
    franchise: string, season: number, rawSubmittedBy: string,
    winner: string, runnerUp: string, missCongeniality: string,
    bestDressed: string, fanFavorite: string, tradeOfTheSeason: string,
    mostImproved: string
) => {
    const submittedBy = normalizeEmail(rawSubmittedBy);
    logger.info('LeagueOps.Service.ts: submitSeasonFinale() - storing response', {franchise, season, submittedBy});
    const seasonId = await seasonIdFor(prisma, franchise, season);
    const submittedById = await userIdFor(prisma, submittedBy);
    const votes = await voteRows<SeasonFinaleCategory, keyof FinaleVotes>(seasonId, FINALE_FIELDS,
        { winner, runnerUp, missCongeniality, bestDressed, fanFavorite, tradeOfTheSeason, mostImproved });
    return toFinaleResponse(await prisma.seasonFinaleResponse.create({
        data: { seasonId, submittedById, votes: { create: votes } },
        include: finaleResponseInclude,
    }));
};

// Doc: Returns all EpisodeResult records for a franchise/season, ordered by episode ascending.
export const getEpisodeHistory = async (franchise: string, season: number) => {
    logger.info('LeagueOps.Service.ts: getEpisodeHistory() - fetching episode results', {franchise, season});
    const rows = await prisma.episodeResult.findMany({
        where: seasonWhere(franchise, season),
        include: episodeResultInclude,
        orderBy: { episode: 'asc' },
    });
    return rows.map(toEpisodeResult);
};

// Doc: Returns backend-tallied fan survey results per episode (plurality winner per category).
// Doc: Only includes episodes whose survey window has closed (endDate in the past). For an archived season, whose
// Doc: surveys have moved to FanSurveyHistory/FanSurveyDataHistory (#120), it reads those instead.
export const getTalliedFanSurveyResults = async (franchise: string, season: number): Promise<TalliedEpisodeSurvey[]> => {
    logger.info('LeagueOps.Service.ts: getTalliedFanSurveyResults() - tallying fan survey responses', {franchise, season});
    const now = new Date();
    const liveCount = await prisma.fanSurvey.count({ where: seasonWhere(franchise, season) });
    const archived = liveCount === 0;
    const closedSurveys = archived
        ? await prisma.fanSurveyHistory.findMany({ where: { ...seasonWhere(franchise, season), endDate: { lt: now } }, select: { episode: true } })
        : await prisma.fanSurvey.findMany({ where: { ...seasonWhere(franchise, season), endDate: { lt: now } }, select: { episode: true } });
    const closedEpisodes = closedSurveys.map(s => s.episode);
    if (closedEpisodes.length === 0) return [];

    const responses: (FanSurveyVotes & { episode: number })[] = archived
        ? await prisma.fanSurveyDataHistory.findMany({
            where: { ...seasonWhere(franchise, season), episode: { in: closedEpisodes } },
            orderBy: { episode: 'asc' },
        })
        : (await prisma.fanSurveyData.findMany({
            where: { survey: { ...seasonWhere(franchise, season), episode: { in: closedEpisodes } } },
            include: { survey: { select: { episode: true } }, votes: fanSurveyResponseInclude.votes },
            orderBy: { survey: { episode: 'asc' } },
        })).map(r => ({ episode: r.survey.episode, ...toFanSurveyVotes(r.votes) }));

    const byEpisode = new Map<number, typeof responses>();
    responses.forEach(r => {
        if (!byEpisode.has(r.episode)) byEpisode.set(r.episode, []);
        byEpisode.get(r.episode)!.push(r);
    });

    return Array.from(byEpisode.entries()).map(([episode, eps]) => ({
        episode,
        queenOfTheWeek:  tallyVotes(eps, 'queenOfTheWeek'),
        bottomOfTheWeek: tallyVotes(eps, 'bottomOfTheWeek'),
        lipSyncWinner:   tallyVotes(eps, 'lipSyncWinner'),
        bestDressed:     tallyVotes(eps, 'bestDressed'),
        worstDressed:    tallyVotes(eps, 'worstDressed'),
        iconicMoment:    tallyVotes(eps, 'iconicMoment'),
        cringeMoment:    tallyVotes(eps, 'cringeMoment'),
    }));
};

// Doc: Outcome of scoring a season's finale poll inside a transaction (#122).
export type FinaleScoreResult =
    | { status: 'scored'; rosters: Roster[] }
    | { status: 'no_responses' }
    | { status: 'no_rosters' };

// Doc: Tallies the season finale poll and awards points to every roster, on the given transaction client.
// Doc: Claims the season first by setting ActiveSeasons.finaleScoredAt where it is null, so the poll is scored
// Doc: at most once: a second call throws AlreadyAppliedError (#122). With no responses or no rosters it
// Doc: writes nothing and claims nothing.
const scoreSeasonFinale = async (tx: Prisma.TransactionClient, franchise: string, season: number): Promise<FinaleScoreResult> => {
    const responses = (await tx.seasonFinaleResponse.findMany({ where: seasonWhere(franchise, season), include: finaleResponseInclude }))
        .map(toFinaleResponse);
    if (responses.length === 0) {
        logger.warn('LeagueOps.Service.ts: scoreSeasonFinale() - no responses found', {franchise, season});
        return { status: 'no_responses' };
    }
    const rosters = await rostersOfSeason(tx, await seasonIdFor(tx, franchise, season));
    if (rosters.length === 0) {
        logger.warn('LeagueOps.Service.ts: scoreSeasonFinale() - no rosters found', {franchise, season});
        return { status: 'no_rosters' };
    }

    const claimed = await tx.activeSeasons.updateMany({
        where: { franchise, season, finaleScoredAt: null },
        data: { finaleScoredAt: new Date() },
    });
    if (claimed.count === 0) {
        throw new AlreadyAppliedError(`The finale poll for ${franchise} season ${season} is already scored, or the season doesn't exist`);
    }

    const winner           = tallyVotes(responses, 'winner');
    const runnerUp         = tallyVotes(responses, 'runnerUp');
    const missCongeniality = tallyVotes(responses, 'missCongeniality');
    const bestDressed      = tallyVotes(responses, 'bestDressed');
    const fanFavorite      = tallyVotes(responses, 'fanFavorite');
    const tradeOfTheSeason = tallyVotes(responses, 'tradeOfTheSeason');
    const mostImproved     = tallyVotes(responses, 'mostImproved');

    logger.info('LeagueOps.Service.ts: scoreSeasonFinale() - vote results', {winner, runnerUp, missCongeniality, bestDressed, fanFavorite, tradeOfTheSeason, mostImproved});

    const scores: Record<string, number> = {};
    const addScore = (queens: string[], pts: number) =>
        queens.forEach(q => { scores[q] = (scores[q] || 0) + pts; });

    addScore(winner,           LeaguePointAwards.WINNER);
    addScore(runnerUp,         LeaguePointAwards.RUNNER_UP);
    addScore(missCongeniality, LeaguePointAwards.MISS_CONGENIALITY);
    addScore(bestDressed,      LeaguePointAwards.BEST_DRESSED);
    addScore(fanFavorite,      LeaguePointAwards.FAN_FAVORITE);
    addScore(tradeOfTheSeason, LeaguePointAwards.TRADE_OF_THE_SEASON);
    addScore(mostImproved,     LeaguePointAwards.MOST_IMPROVED);

    const updated: Roster[] = [];
    for (const roster of rosters) {
        const pointsEarned = roster.queens.reduce((total, queenName) => total + (scores[queenName] || 0), 0);
        updated.push(await buildMergedPointUpdate(roster, pointsEarned, tx));
    }
    logger.info(`LeagueOps.Service.ts: scoreSeasonFinale() - updated ${updated.length} rosters`, {franchise, season});
    return { status: 'scored', rosters: updated };
};

// Doc: Tallies all season finale survey responses, finds the plurality winner per category, and awards points to all rosters, in one transaction.
// Doc: Args: franchise, season - the season to compute
// Doc: Returns: Promise<Roster[] | null> - Updated roster records, or null if there are no responses or no rosters
// Doc: Throws AlreadyAppliedError if the finale was already scored (#122); nothing is written then.
export const computeSeasonFinale = async (franchise: string, season: number): Promise<Roster[] | null> => {
    logger.info('LeagueOps.Service.ts: computeSeasonFinale() - tallying votes', {franchise, season});
    const result = await prisma.$transaction(tx => scoreSeasonFinale(tx, franchise, season), SCORING_TX_OPTIONS);
    return result.status === 'scored' ? result.rosters : null;
};

// Doc: Thrown by closeSeason when the season can't be closed. status is the HTTP status the controller returns.
export class CloseSeasonError extends Error {
    constructor(message: string, public readonly status: 404 | 409) {
        super(message);
        this.name = 'CloseSeasonError';
    }
}

// Doc: Close season (#122): the second and last end-of-season admin step, after endOfSeasonUpdate.
// Doc: In one transaction it scores the finale poll (unless computeSeasonFinale already did), archives the season's
// Doc: leagues, rosters and fan surveys (archiveLeagueSeason) and sets the season INACTIVE. If any part fails, nothing is
// Doc: written. With no finale responses it archives anyway, since there is nothing to score.
// Doc: Throws CloseSeasonError: 404 if the season doesn't exist; 409 if it is already INACTIVE or endOfSeasonUpdate hasn't run.
// Doc: Returns: what was scored and archived
export const closeSeason = async (franchise: string, season: number) => {
    logger.info('LeagueOps.Service.ts: closeSeason() - closing season', {franchise, season});
    const record = await getSeasonRecord(franchise, season);
    if (!record) {
        throw new CloseSeasonError(`Season ${franchise} ${season} not found`, 404);
    }
    if (record.activityStatus === ActivityStatus.INACTIVE) {
        throw new CloseSeasonError(`Season ${franchise} ${season} is already closed`, 409);
    }
    if (!record.endedAt) {
        throw new CloseSeasonError(`Run the end of season update for ${franchise} ${season} before closing it`, 409);
    }

    return prisma.$transaction(async (tx) => {
        const finale: FinaleScoreResult['status'] | 'already_scored' = record.finaleScoredAt
            ? 'already_scored'
            : (await scoreSeasonFinale(tx, franchise, season)).status;
        const archived = await archiveLeagueSeason(tx, franchise, season);
        await tx.activeSeasons.update({
            where: { franchise_season: { franchise, season } },
            data: { activityStatus: ActivityStatus.INACTIVE },
        });
        logger.info('LeagueOps.Service.ts: closeSeason() - season closed', {franchise, season, finale, ...archived});
        return { finale, ...archived };
    }, { timeout: 60_000, maxWait: 10_000 });
};

// Doc: Applies end-of-season league point awards directly to rosters, bypassing the fan survey tally.
// Doc: Finishing places score winner +50, runner-up +30, third +15 and fourth +5 (#48). Third and fourth replace the
// Doc: elimination penalty and their status flips to ELIMINATED. Every other remaining ACTIVE queen is treated as
// Doc: eliminated in the finale: she takes the standard PointManipulation.ELIMINATED penalty and her status flips to ELIMINATED.
// Doc: Winner/runnerUp queens have their status flipped to WINNER/RUNNER_UP. Caller is responsible for
// Doc: closing the season afterward with POST /admin/closeSeason (#122), which this enables by setting ActiveSeasons.endedAt.
// Doc: Award categories beyond winner/runnerUp (e.g. bestDressed, missCongeniality, fanFavorite, tradeOfTheSeason, mostImproved
// Doc: from LeaguePointAwards) can be added as additional optional params later without changing this function's shape.
// Doc: Args: franchise, season, episode - identifies the finale episode being closed out; winner, runnerUp, thirdPlace, fourthPlace - queen name(s) receiving each award
// Doc: Callers are expected to have already validated that winner/runnerUp are known, currently-ACTIVE queens.
// Doc: Returns: Promise<Roster[] | null> - Updated roster records or null if no rosters found
export const endOfSeasonUpdate = async (
    franchise: string, season: number, episode: number,
    winner: string[], runnerUp: string[],
    thirdPlace: string[] = [], fourthPlace: string[] = []
) => {
    logger.info('LeagueOps.Service.ts: endOfSeasonUpdate() - applying end of season awards', {franchise, season, episode, winner, runnerUp, thirdPlace, fourthPlace});

    try {
        const rosters = await getRostersByFranchiseAndLeague(franchise, season);
        if (!rosters || rosters.length === 0) {
            logger.error('LeagueOps.Service.ts: endOfSeasonUpdate() - no rosters found', {franchise, season});
            return null;
        }

        const queens = await getQueensByFranchiseAndSeason(franchise, season);
        const namedQueens = new Set([...winner, ...runnerUp, ...thirdPlace, ...fourthPlace]);
        const eliminated = queens
            .filter(q => q.status === QueenStatus.ACTIVE && !namedQueens.has(q.name))
            .map(q => q.name);
        const placedOut = [...thirdPlace, ...fourthPlace];

        let scores: Record<string, number> = {};
        const addScore = (queenNames: string[], pts: number) =>
            queenNames.forEach(q => { scores[q] = (scores[q] || 0) + pts; });

        addScore(winner,     LeaguePointAwards.WINNER);
        addScore(runnerUp,   LeaguePointAwards.RUNNER_UP);
        addScore(thirdPlace, LeaguePointAwards.THIRD_PLACE);
        addScore(fourthPlace, LeaguePointAwards.FOURTH_PLACE);
        addScore(eliminated, PointManipulation.ELIMINATED);

        const results = await prisma.$transaction(async (tx) => {
            const updated: Roster[] = [];
            for (const roster of rosters) {
                const pointsEarned = roster.queens.reduce((total, queenName) =>
                    total + (scores[queenName] || 0), 0);
                updated.push(await buildMergedPointUpdate(roster, pointsEarned, tx));
            }
            return updated;
        }, SCORING_TX_OPTIONS);
        logger.info(`LeagueOps.Service.ts: endOfSeasonUpdate() - updated ${results.length} rosters`, {franchise, season, episode});

        const inSeason = seasonWhere(franchise, season);
        if (winner.length > 0) {
            await prisma.queen.updateMany({ where: { ...inSeason, name: { in: winner } }, data: { status: QueenStatus.WINNER } });
        }
        if (runnerUp.length > 0) {
            await prisma.queen.updateMany({ where: { ...inSeason, name: { in: runnerUp } }, data: { status: QueenStatus.RUNNER_UP } });
        }
        if (eliminated.length > 0 || placedOut.length > 0) {
            await prisma.queen.updateMany({ where: { ...inSeason, name: { in: [...placedOut, ...eliminated] } }, data: { status: QueenStatus.ELIMINATED } });
        }
        logger.info('LeagueOps.Service.ts: endOfSeasonUpdate() - queen statuses updated', {franchise, season, winner, runnerUp, thirdPlace, fourthPlace, eliminated});

        // Marks step 1 done, so POST /admin/closeSeason can run (#122).
        await prisma.activeSeasons.updateMany({ where: { franchise, season }, data: { endedAt: new Date() } });

        return results;
    } catch (error) {
        logger.error('LeagueOps.Service.ts: endOfSeasonUpdate() - transaction failed', {franchise, season, episode, error});
        return null;
    }
};