import * as bcrypt from 'bcrypt';
import { Prisma } from '@prisma/client';
import prisma from '../db/prisma.client';
import logger from '../util/logger/LoggerImpl';
import { getFile, listKeys } from '../util/aws/S3Manager';
import { DatabaseDump, DatabaseDumpTables, RestoreDatabaseBody } from '../types/api-types';

const BACKUP_PREFIX = 'database_backup/';

// Doc: Registry of every table exposed to the admin database viewer, keyed by the name shown in the
// Doc: dropdown. Each entry's fetchAll() is the table's admin-gated "fetch all" method — add new
// Doc: models here to make them selectable. User rows have their password hash stripped.
export const TABLE_REGISTRY: Record<string, { fetchAll: () => Promise<Record<string, unknown>[]> }> = {
    users:                 { fetchAll: () => prisma.user.findMany({ select: { id: true, email: true, displayName: true, createdAt: true } }) },
    leagues:               { fetchAll: () => prisma.league.findMany() },
    rosters:                { fetchAll: () => prisma.roster.findMany() },
    leagueHistory:          { fetchAll: () => prisma.leagueHistory.findMany() },
    rosterHistory:          { fetchAll: () => prisma.rosterHistory.findMany() },
    pointAdjustments:       { fetchAll: () => prisma.pointAdjustment.findMany() },
    notifications:          { fetchAll: () => prisma.notification.findMany() },
    queens:                 { fetchAll: () => prisma.queen.findMany() },
    activeSeasons:          { fetchAll: () => prisma.activeSeasons.findMany() },
    brackets:               { fetchAll: () => prisma.bracket.findMany() },
    fanSurveys:             { fetchAll: () => prisma.fanSurvey.findMany() },
    fanSurveyData:          { fetchAll: () => prisma.fanSurveyData.findMany() },
    seasonFinaleResponses:  { fetchAll: () => prisma.seasonFinaleResponse.findMany() },
    episodeResults:         { fetchAll: () => prisma.episodeResult.findMany() },
    weeklySurveyResults:    { fetchAll: () => prisma.weeklySurveyResult.findMany() },
    leagueMembers:          { fetchAll: () => prisma.leagueMember.findMany() },
    rosterQueens:           { fetchAll: () => prisma.rosterQueen.findMany() },
    leagueJoinRequests:     { fetchAll: () => prisma.leagueJoinRequest.findMany() },
    joinRequestQueens:      { fetchAll: () => prisma.joinRequestQueen.findMany() },
    leagueInvites:          { fetchAll: () => prisma.leagueInvite.findMany({ select: { id: true, leagueId: true, createdAt: true } }) },
    pointAdjustmentQueens:  { fetchAll: () => prisma.pointAdjustmentQueen.findMany() },
    pointAdjustmentScores:  { fetchAll: () => prisma.pointAdjustmentScore.findMany() },
    fanSurveyVotes:         { fetchAll: () => prisma.fanSurveyVote.findMany() },
    seasonFinaleVotes:      { fetchAll: () => prisma.seasonFinaleVote.findMany() },
    episodeResultQueens:    { fetchAll: () => prisma.episodeResultQueen.findMany() },
    workflowExecutionResults: { fetchAll: () => prisma.workflowExecutionResults.findMany() },
    workflowExecutions:     { fetchAll: () => prisma.workflowExecution.findMany() },
    episodeRosterScores:    { fetchAll: () => prisma.episodeRosterScore.findMany() },
    fanSurveyHistory:       { fetchAll: () => prisma.fanSurveyHistory.findMany() },
    fanSurveyDataHistory:   { fetchAll: () => prisma.fanSurveyDataHistory.findMany() },
};

// Doc: The dropdown's table list — sorted names from TABLE_REGISTRY.
export const listTableNames = (): string[] => Object.keys(TABLE_REGISTRY).sort();

// Doc: Runs the given table's fetchAll(). Returns undefined if the table name isn't registered.
export const fetchTableRecords = async (table: string): Promise<Record<string, unknown>[] | undefined> => {
    const entry = TABLE_REGISTRY[table];
    if (!entry) return undefined;
    return entry.fetchAll();
};

// Doc: Values a table's insert() needs during a restore, computed once per restore.
interface RestoreContext {
    placeholderPassword: string;
}

// Doc: One table in a database dump. `key` is the table's dump key, `model` its Prisma model name
// Doc: (which is also the Postgres table name: no model uses @@map), and `idColumn` its
// Doc: autoincrement primary key, whose sequence is reset after a restore.
interface DumpTableEntry<K extends keyof DatabaseDumpTables, M extends Prisma.ModelName> {
    key: K;
    model: M;
    // Null for a table whose primary key isn't an autoincrement column (no sequence to reset).
    idColumn: string | null;
    fetchAll: () => Promise<DatabaseDumpTables[K]['records']>;
    wipe: (db: Prisma.TransactionClient) => Promise<Prisma.BatchPayload>;
    // Inserts this table's records from a restore payload. A missing key restores the table empty.
    // Returns the number of records inserted.
    restore: (tables: Partial<DatabaseDumpTables>, ctx: RestoreContext, db: Prisma.TransactionClient) => Promise<number>;
}

// Doc: Builds a DUMP_TABLES entry. Typing insert() against the table's own record type here keeps
// Doc: each entry type-safe while the list itself can be iterated generically.
const dumpTable = <K extends keyof DatabaseDumpTables, M extends Prisma.ModelName>(spec: {
    key: K;
    model: M;
    idColumn: string | null;
    fetchAll: () => Promise<DatabaseDumpTables[K]['records']>;
    wipe: (db: Prisma.TransactionClient) => Promise<Prisma.BatchPayload>;
    insert: (records: DatabaseDumpTables[K]['records'], ctx: RestoreContext, db: Prisma.TransactionClient) => Promise<unknown>;
}): DumpTableEntry<K, M> => ({
    key: spec.key,
    model: spec.model,
    idColumn: spec.idColumn,
    fetchAll: spec.fetchAll,
    wipe: spec.wipe,
    restore: async (tables, ctx, db) => {
        const table = tables[spec.key];
        const records = table?.records ?? [];
        // Skip empty tables to avoid no-op createMany calls.
        if (records.length === 0) return 0;
        await spec.insert(records, ctx, db);
        return records.length;
    },
});

// Doc: Every Prisma model, in foreign-key order: parents before children. This one list drives the
// Doc: dump, the restore's wipe (reverse order), its inserts (this order) and the sequence resets,
// Doc: so they can't diverge. Since #117 the tables are linked by real foreign keys (see docs/data-model.md),
// Doc: so the order matters: a child inserted before its parent fails the restore.
// Doc: When you add a model, add its entry here and its key to DatabaseDumpTables (api-types.ts);
// Doc: the guard below fails the build until you do. A model with @@map needs its table name here.
const DUMP_TABLES = [
    dumpTable({
        key: 'users', model: 'User', idColumn: 'id',
        // Password hashes are never dumped.
        fetchAll: async () => (await prisma.user.findMany()).map(({ password: _omit, ...rest }) => rest),
        wipe: (db) => db.user.deleteMany(),
        // Restored users get a placeholder password, since the dump has no hashes.
        insert: (records, ctx, db) => db.user.createMany({
            data: records.map((u) => ({ ...u, password: ctx.placeholderPassword })),
        }),
    }),
    dumpTable({
        key: 'memberships', model: 'Membership', idColumn: 'id',
        fetchAll: () => prisma.membership.findMany(),
        wipe: (db) => db.membership.deleteMany(),
        insert: (records, _ctx, db) => db.membership.createMany({ data: records }),
    }),
    dumpTable({
        key: 'activeSeasons', model: 'ActiveSeasons', idColumn: 'seasonId',
        fetchAll: () => prisma.activeSeasons.findMany(),
        wipe: (db) => db.activeSeasons.deleteMany(),
        insert: (records, _ctx, db) => db.activeSeasons.createMany({ data: records }),
    }),
    dumpTable({
        key: 'brackets', model: 'Bracket', idColumn: 'bracketId',
        fetchAll: () => prisma.bracket.findMany(),
        wipe: (db) => db.bracket.deleteMany(),
        insert: (records, _ctx, db) => db.bracket.createMany({ data: records }),
    }),
    dumpTable({
        key: 'queens', model: 'Queen', idColumn: 'queenId',
        fetchAll: () => prisma.queen.findMany(),
        wipe: (db) => db.queen.deleteMany(),
        insert: (records, _ctx, db) => db.queen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagues', model: 'League', idColumn: 'id',
        fetchAll: () => prisma.league.findMany(),
        wipe: (db) => db.league.deleteMany(),
        insert: (records, _ctx, db) => db.league.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueMembers', model: 'LeagueMember', idColumn: null,
        fetchAll: () => prisma.leagueMember.findMany(),
        wipe: (db) => db.leagueMember.deleteMany(),
        insert: (records, _ctx, db) => db.leagueMember.createMany({ data: records }),
    }),
    dumpTable({
        key: 'rosters', model: 'Roster', idColumn: 'recordId',
        fetchAll: () => prisma.roster.findMany(),
        wipe: (db) => db.roster.deleteMany(),
        insert: (records, _ctx, db) => db.roster.createMany({ data: records }),
    }),
    dumpTable({
        key: 'rosterQueens', model: 'RosterQueen', idColumn: null,
        fetchAll: () => prisma.rosterQueen.findMany(),
        wipe: (db) => db.rosterQueen.deleteMany(),
        insert: (records, _ctx, db) => db.rosterQueen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueJoinRequests', model: 'LeagueJoinRequest', idColumn: 'id',
        fetchAll: () => prisma.leagueJoinRequest.findMany(),
        wipe: (db) => db.leagueJoinRequest.deleteMany(),
        insert: (records, _ctx, db) => db.leagueJoinRequest.createMany({ data: records }),
    }),
    dumpTable({
        key: 'joinRequestQueens', model: 'JoinRequestQueen', idColumn: null,
        fetchAll: () => prisma.joinRequestQueen.findMany(),
        wipe: (db) => db.joinRequestQueen.deleteMany(),
        insert: (records, _ctx, db) => db.joinRequestQueen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueInvites', model: 'LeagueInvite', idColumn: 'id',
        fetchAll: () => prisma.leagueInvite.findMany(),
        wipe: (db) => db.leagueInvite.deleteMany(),
        insert: (records, _ctx, db) => db.leagueInvite.createMany({ data: records }),
    }),
    dumpTable({
        key: 'notifications', model: 'Notification', idColumn: 'notifId',
        fetchAll: () => prisma.notification.findMany(),
        wipe: (db) => db.notification.deleteMany(),
        insert: (records, _ctx, db) => db.notification.createMany({ data: records }),
    }),
    dumpTable({
        key: 'pointAdjustments', model: 'PointAdjustment', idColumn: 'id',
        fetchAll: () => prisma.pointAdjustment.findMany(),
        wipe: (db) => db.pointAdjustment.deleteMany(),
        insert: (records, _ctx, db) => db.pointAdjustment.createMany({ data: records }),
    }),
    dumpTable({
        key: 'pointAdjustmentQueens', model: 'PointAdjustmentQueen', idColumn: null,
        fetchAll: () => prisma.pointAdjustmentQueen.findMany(),
        wipe: (db) => db.pointAdjustmentQueen.deleteMany(),
        insert: (records, _ctx, db) => db.pointAdjustmentQueen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'pointAdjustmentScores', model: 'PointAdjustmentScore', idColumn: 'id',
        fetchAll: () => prisma.pointAdjustmentScore.findMany(),
        wipe: (db) => db.pointAdjustmentScore.deleteMany(),
        insert: (records, _ctx, db) => db.pointAdjustmentScore.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueHistory', model: 'LeagueHistory', idColumn: 'id',
        fetchAll: () => prisma.leagueHistory.findMany(),
        wipe: (db) => db.leagueHistory.deleteMany(),
        insert: (records, _ctx, db) => db.leagueHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'rosterHistory', model: 'RosterHistory', idColumn: 'recordId',
        fetchAll: () => prisma.rosterHistory.findMany(),
        wipe: (db) => db.rosterHistory.deleteMany(),
        insert: (records, _ctx, db) => db.rosterHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveys', model: 'FanSurvey', idColumn: 'id',
        fetchAll: () => prisma.fanSurvey.findMany(),
        wipe: (db) => db.fanSurvey.deleteMany(),
        insert: (records, _ctx, db) => db.fanSurvey.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyData', model: 'FanSurveyData', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyData.findMany(),
        wipe: (db) => db.fanSurveyData.deleteMany(),
        insert: (records, _ctx, db) => db.fanSurveyData.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyVotes', model: 'FanSurveyVote', idColumn: null,
        fetchAll: () => prisma.fanSurveyVote.findMany(),
        wipe: (db) => db.fanSurveyVote.deleteMany(),
        insert: (records, _ctx, db) => db.fanSurveyVote.createMany({ data: records }),
    }),
    dumpTable({
        key: 'surveyJobs', model: 'SurveyJob', idColumn: 'id',
        fetchAll: () => prisma.surveyJob.findMany(),
        wipe: (db) => db.surveyJob.deleteMany(),
        insert: (records, _ctx, db) => db.surveyJob.createMany({
            data: records.map((r) => ({ ...r, result: r.result === null ? Prisma.DbNull : r.result as Prisma.InputJsonValue })),
        }),
    }),
    dumpTable({
        key: 'seasonFinaleResponses', model: 'SeasonFinaleResponse', idColumn: 'id',
        fetchAll: () => prisma.seasonFinaleResponse.findMany(),
        wipe: (db) => db.seasonFinaleResponse.deleteMany(),
        insert: (records, _ctx, db) => db.seasonFinaleResponse.createMany({ data: records }),
    }),
    dumpTable({
        key: 'seasonFinaleVotes', model: 'SeasonFinaleVote', idColumn: null,
        fetchAll: () => prisma.seasonFinaleVote.findMany(),
        wipe: (db) => db.seasonFinaleVote.deleteMany(),
        insert: (records, _ctx, db) => db.seasonFinaleVote.createMany({ data: records }),
    }),
    dumpTable({
        key: 'episodeResults', model: 'EpisodeResult', idColumn: 'id',
        fetchAll: () => prisma.episodeResult.findMany(),
        wipe: (db) => db.episodeResult.deleteMany(),
        insert: (records, _ctx, db) => db.episodeResult.createMany({ data: records }),
    }),
    dumpTable({
        key: 'episodeResultQueens', model: 'EpisodeResultQueen', idColumn: null,
        fetchAll: () => prisma.episodeResultQueen.findMany(),
        wipe: (db) => db.episodeResultQueen.deleteMany(),
        insert: (records, _ctx, db) => db.episodeResultQueen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'episodeRosterScores', model: 'EpisodeRosterScore', idColumn: 'id',
        fetchAll: () => prisma.episodeRosterScore.findMany(),
        wipe: (db) => db.episodeRosterScore.deleteMany(),
        insert: (records, _ctx, db) => db.episodeRosterScore.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyHistory', model: 'FanSurveyHistory', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyHistory.findMany(),
        wipe: (db) => db.fanSurveyHistory.deleteMany(),
        insert: (records, _ctx, db) => db.fanSurveyHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyDataHistory', model: 'FanSurveyDataHistory', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyDataHistory.findMany(),
        wipe: (db) => db.fanSurveyDataHistory.deleteMany(),
        insert: (records, _ctx, db) => db.fanSurveyDataHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'weeklySurveyResults', model: 'WeeklySurveyResult', idColumn: 'id',
        fetchAll: () => prisma.weeklySurveyResult.findMany(),
        wipe: (db) => db.weeklySurveyResult.deleteMany(),
        insert: (records, _ctx, db) => db.weeklySurveyResult.createMany({ data: records }),
    }),
    dumpTable({
        key: 'workflowExecutionResults', model: 'WorkflowExecutionResults', idColumn: 'id',
        fetchAll: () => prisma.workflowExecutionResults.findMany(),
        wipe: (db) => db.workflowExecutionResults.deleteMany(),
        insert: (records, _ctx, db) => db.workflowExecutionResults.createMany({ data: records }),
    }),
    dumpTable({
        key: 'workflowExecutions', model: 'WorkflowExecution', idColumn: null,
        fetchAll: () => prisma.workflowExecution.findMany(),
        wipe: (db) => db.workflowExecution.deleteMany(),
        insert: (records, _ctx, db) => db.workflowExecution.createMany({
            data: records.map((r) => ({ ...r, steps: r.steps as Prisma.InputJsonValue })),
        }),
    }),
    dumpTable({
        key: 'jobLeases', model: 'JobLease', idColumn: null,
        fetchAll: () => prisma.jobLease.findMany(),
        wipe: (db) => db.jobLease.deleteMany(),
        insert: (records, _ctx, db) => db.jobLease.createMany({ data: records }),
    }),
] as const;

// Doc: Build-time guard: every Prisma model and every DatabaseDumpTables key must have a DUMP_TABLES
// Doc: entry. If `npm run build` fails here with "Type 'true' is not assignable to type '"X"'", X is
// Doc: a model (or dump key) that's missing: add its entry to DUMP_TABLES (in FK order) and its key
// Doc: to DatabaseDumpTables in api-types.ts.
type UndumpedModel = Exclude<Prisma.ModelName, (typeof DUMP_TABLES)[number]['model']>;
type UndumpedKey = Exclude<keyof DatabaseDumpTables, (typeof DUMP_TABLES)[number]['key']>;
const everyModelIsDumped: [UndumpedModel] extends [never] ? true : UndumpedModel = true;
const everyDumpKeyIsFilled: [UndumpedKey] extends [never] ? true : UndumpedKey = true;
void everyModelIsDumped;
void everyDumpKeyIsFilled;

// Doc: Reads every table (every Prisma model, enforced at build time by the guard above) and returns
// Doc: the full dump as a plain JSON-serializable object. User password hashes are omitted. Shared by
// Doc: the GET /admin/dump route (admin.controller.ts) and the DatabaseBackup workflow
// Doc: (workflows/databaseBackup.ts), so both stay in sync.
export const buildDatabaseDump = async (): Promise<DatabaseDump> => {
    logger.debug('Admin.Service.ts: buildDatabaseDump() - querying all tables');

    const results = await Promise.all(DUMP_TABLES.map((t) => t.fetchAll()));

    const tables: Record<string, { count: number; records: unknown[] }> = {};
    DUMP_TABLES.forEach((t, i) => {
        tables[t.key] = { count: results[i].length, records: results[i] };
    });

    return {
        timestamp: new Date().toISOString(),
        // Safe: DUMP_TABLES has an entry for every key (everyDumpKeyIsFilled).
        tables: tables as unknown as DatabaseDumpTables,
    };
};

// Doc: How long a restore may take. The whole restore is one transaction, so a large dump needs far more than
// Doc: Prisma's 5s default.
const RESTORE_TX_OPTIONS = { timeout: 5 * 60_000, maxWait: 30_000 };

// Doc: Wipes every table and re-inserts records from a dump's `tables` object (the shape returned by
// Doc: buildDatabaseDump()). Covers every Prisma model, in DUMP_TABLES's foreign-key order: the wipe
// Doc: runs children first, the inserts parents first. A table missing from `tables` is restored empty.
// Doc: All or nothing (#117): the wipe, every insert and the sequence resets run in one transaction, so a dump
// Doc: that breaks a foreign key or a unique key leaves the database exactly as it was. Dumps taken before
// Doc: #117 have the old string columns and fail this way; they can't be restored.
// Doc: Users are restored with a placeholder password ('RESTORE_PLACEHOLDER') since hashes are never included in dumps.
// Doc: Auto-increment sequences are reset afterward so new records don't collide with restored IDs.
// Doc: Shared by POST /admin/dump and POST /admin/restoreFromBackup.
export const restoreDatabaseFromDump = async (tables: RestoreDatabaseBody['tables']): Promise<void> => {
    // Placeholder hash for restored users — passwords were stripped from the dump.
    const ctx: RestoreContext = { placeholderPassword: await bcrypt.hash('RESTORE_PLACEHOLDER', 10) };

    await prisma.$transaction(async (tx) => {
        // Wipe every table first, children before parents, to respect FK constraints.
        for (const t of [...DUMP_TABLES].reverse()) {
            await t.wipe(tx);
        }
        logger.info('Admin.Service.ts: restoreDatabaseFromDump() - all tables wiped (uncommitted)');

        // Re-insert each table, parents before children.
        for (const t of DUMP_TABLES) {
            await t.restore(tables, ctx, tx);
        }

        // Reset auto-increment sequences so the next insert doesn't collide with restored IDs.
        // Identifiers come only from the hardcoded DUMP_TABLES list, never from the request.
        for (const t of DUMP_TABLES) {
            if (!t.idColumn) continue;
            await tx.$executeRaw(Prisma.sql`SELECT setval(pg_get_serial_sequence(${`"${t.model}"`}, ${t.idColumn}), COALESCE((SELECT MAX(${Prisma.raw(`"${t.idColumn}"`)}) FROM ${Prisma.raw(`"${t.model}"`)}), 1))`);
        }
    }, RESTORE_TX_OPTIONS);

    logger.info('Admin.Service.ts: restoreDatabaseFromDump() - restore complete');
};

// Doc: Lists the <date-time> folder names of every backup under database_backup/ in S3
// Doc: (e.g. "2026-08-31T14-05-22Z"), sorted ascending — ISO-8601-with-dashed-time sorts
// Doc: chronologically as a plain string, so the last entry is always the most recent.
export const listBackupTimestamps = async (): Promise<string[]> => {
    const keys = await listKeys(BACKUP_PREFIX);
    const timestamps = new Set<string>();
    for (const key of keys) {
        const match = key.slice(BACKUP_PREFIX.length).match(/^([^/]+)\//);
        if (match) timestamps.add(match[1]);
    }
    return Array.from(timestamps).sort();
};

// Doc: Resolves the S3 key of a backup's dump.json. With no `date`, returns the single most recent
// Doc: backup. With `date`, matches it against the start of each backup's <date-time> folder name
// Doc: (e.g. "2026-08-31" matches every backup taken that day) and returns the latest match.
// Doc: Returns undefined if no backups exist (or none match `date`).
export const resolveBackupKey = async (date?: string): Promise<string | undefined> => {
    const timestamps = await listBackupTimestamps();
    const candidates = date ? timestamps.filter(t => t.startsWith(date)) : timestamps;
    const latest = candidates[candidates.length - 1];
    return latest ? `${BACKUP_PREFIX}${latest}/dump.json` : undefined;
};

export interface RestoredFromBackup {
    key: string;
    backupTimestamp?: string;
}

// Doc: Downloads a database dump from S3 (latest, or the latest matching `date`) and restores it.
// Doc: Returns undefined if no matching backup was found; otherwise the S3 key and the dump's own
// Doc: recorded `timestamp` field (from buildDatabaseDump(), not the S3 folder name).
export const restoreDatabaseFromBackup = async (date?: string): Promise<RestoredFromBackup | undefined> => {
    const key = await resolveBackupKey(date);
    if (!key) return undefined;

    logger.info('Admin.Service.ts: restoreDatabaseFromBackup() - downloading backup', { key });
    const body = await getFile(key);
    const dump: { timestamp?: string; tables: RestoreDatabaseBody['tables'] } = JSON.parse(body.toString('utf-8'));

    await restoreDatabaseFromDump(dump.tables);

    return { key, backupTimestamp: dump.timestamp };
};
