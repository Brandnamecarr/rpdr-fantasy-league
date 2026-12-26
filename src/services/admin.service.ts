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
    wipe: () => Prisma.PrismaPromise<Prisma.BatchPayload>;
    // Inserts this table's records from a restore payload. A missing key restores the table empty.
    // Returns the number of records inserted.
    restore: (tables: Partial<DatabaseDumpTables>, ctx: RestoreContext) => Promise<number>;
}

// Doc: Builds a DUMP_TABLES entry. Typing insert() against the table's own record type here keeps
// Doc: each entry type-safe while the list itself can be iterated generically.
const dumpTable = <K extends keyof DatabaseDumpTables, M extends Prisma.ModelName>(spec: {
    key: K;
    model: M;
    idColumn: string | null;
    fetchAll: () => Promise<DatabaseDumpTables[K]['records']>;
    wipe: () => Prisma.PrismaPromise<Prisma.BatchPayload>;
    insert: (records: DatabaseDumpTables[K]['records'], ctx: RestoreContext) => Promise<unknown>;
}): DumpTableEntry<K, M> => ({
    key: spec.key,
    model: spec.model,
    idColumn: spec.idColumn,
    fetchAll: spec.fetchAll,
    wipe: spec.wipe,
    restore: async (tables, ctx) => {
        const table = tables[spec.key];
        const records = table?.records ?? [];
        // Skip empty tables to avoid no-op createMany calls.
        if (records.length === 0) return 0;
        await spec.insert(records, ctx);
        return records.length;
    },
});

// Doc: Every Prisma model, in foreign-key order: parents before children. This one list drives the
// Doc: dump, the restore's wipe (reverse order), its inserts (this order) and the sequence resets,
// Doc: so they can't diverge. Real FKs: Membership.userId -> User.id, FanSurveyData.surveyId ->
// Doc: FanSurvey.id, PointAdjustmentScore.adjustmentId -> PointAdjustment.id; Notification.joinRequestId points at LeagueJoinRequest without an FK.
// Doc: When you add a model, add its entry here and its key to DatabaseDumpTables (api-types.ts);
// Doc: the guard below fails the build until you do. A model with @@map needs its table name here.
const DUMP_TABLES = [
    dumpTable({
        key: 'users', model: 'User', idColumn: 'id',
        // Password hashes are never dumped.
        fetchAll: async () => (await prisma.user.findMany()).map(({ password: _omit, ...rest }) => rest),
        wipe: () => prisma.user.deleteMany(),
        // Restored users get a placeholder password, since the dump has no hashes.
        insert: (records, ctx) => prisma.user.createMany({
            data: records.map((u) => ({ ...u, password: ctx.placeholderPassword })),
        }),
    }),
    dumpTable({
        key: 'memberships', model: 'Membership', idColumn: 'id',
        fetchAll: () => prisma.membership.findMany(),
        wipe: () => prisma.membership.deleteMany(),
        insert: (records) => prisma.membership.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagues', model: 'League', idColumn: 'id',
        fetchAll: () => prisma.league.findMany(),
        wipe: () => prisma.league.deleteMany(),
        insert: (records) => prisma.league.createMany({ data: records }),
    }),
    dumpTable({
        key: 'rosters', model: 'Roster', idColumn: 'recordId',
        fetchAll: () => prisma.roster.findMany(),
        wipe: () => prisma.roster.deleteMany(),
        insert: (records) => prisma.roster.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueJoinRequests', model: 'LeagueJoinRequest', idColumn: 'id',
        fetchAll: () => prisma.leagueJoinRequest.findMany(),
        wipe: () => prisma.leagueJoinRequest.deleteMany(),
        insert: (records) => prisma.leagueJoinRequest.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueInvites', model: 'LeagueInvite', idColumn: 'id',
        fetchAll: () => prisma.leagueInvite.findMany(),
        wipe: () => prisma.leagueInvite.deleteMany(),
        insert: (records) => prisma.leagueInvite.createMany({ data: records }),
    }),
    dumpTable({
        key: 'pointAdjustments', model: 'PointAdjustment', idColumn: 'id',
        fetchAll: () => prisma.pointAdjustment.findMany(),
        wipe: () => prisma.pointAdjustment.deleteMany(),
        insert: (records) => prisma.pointAdjustment.createMany({ data: records }),
    }),
    dumpTable({
        key: 'pointAdjustmentScores', model: 'PointAdjustmentScore', idColumn: 'id',
        fetchAll: () => prisma.pointAdjustmentScore.findMany(),
        wipe: () => prisma.pointAdjustmentScore.deleteMany(),
        insert: (records) => prisma.pointAdjustmentScore.createMany({ data: records }),
    }),
    dumpTable({
        key: 'leagueHistory', model: 'LeagueHistory', idColumn: 'id',
        fetchAll: () => prisma.leagueHistory.findMany(),
        wipe: () => prisma.leagueHistory.deleteMany(),
        insert: (records) => prisma.leagueHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'rosterHistory', model: 'RosterHistory', idColumn: 'recordId',
        fetchAll: () => prisma.rosterHistory.findMany(),
        wipe: () => prisma.rosterHistory.deleteMany(),
        insert: (records) => prisma.rosterHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'notifications', model: 'Notification', idColumn: 'notifId',
        fetchAll: () => prisma.notification.findMany(),
        wipe: () => prisma.notification.deleteMany(),
        insert: (records) => prisma.notification.createMany({ data: records }),
    }),
    dumpTable({
        key: 'queens', model: 'Queen', idColumn: 'queenId',
        fetchAll: () => prisma.queen.findMany(),
        wipe: () => prisma.queen.deleteMany(),
        insert: (records) => prisma.queen.createMany({ data: records }),
    }),
    dumpTable({
        key: 'activeSeasons', model: 'ActiveSeasons', idColumn: 'seasonId',
        fetchAll: () => prisma.activeSeasons.findMany(),
        wipe: () => prisma.activeSeasons.deleteMany(),
        insert: (records) => prisma.activeSeasons.createMany({ data: records }),
    }),
    dumpTable({
        key: 'brackets', model: 'Bracket', idColumn: 'bracketId',
        fetchAll: () => prisma.bracket.findMany(),
        wipe: () => prisma.bracket.deleteMany(),
        insert: (records) => prisma.bracket.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveys', model: 'FanSurvey', idColumn: 'id',
        fetchAll: () => prisma.fanSurvey.findMany(),
        wipe: () => prisma.fanSurvey.deleteMany(),
        insert: (records) => prisma.fanSurvey.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyData', model: 'FanSurveyData', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyData.findMany(),
        wipe: () => prisma.fanSurveyData.deleteMany(),
        insert: (records) => prisma.fanSurveyData.createMany({ data: records }),
    }),
    dumpTable({
        key: 'seasonFinaleResponses', model: 'SeasonFinaleResponse', idColumn: 'id',
        fetchAll: () => prisma.seasonFinaleResponse.findMany(),
        wipe: () => prisma.seasonFinaleResponse.deleteMany(),
        insert: (records) => prisma.seasonFinaleResponse.createMany({ data: records }),
    }),
    dumpTable({
        key: 'episodeResults', model: 'EpisodeResult', idColumn: 'id',
        fetchAll: () => prisma.episodeResult.findMany(),
        wipe: () => prisma.episodeResult.deleteMany(),
        insert: (records) => prisma.episodeResult.createMany({ data: records }),
    }),
    dumpTable({
        key: 'episodeRosterScores', model: 'EpisodeRosterScore', idColumn: 'id',
        fetchAll: () => prisma.episodeRosterScore.findMany(),
        wipe: () => prisma.episodeRosterScore.deleteMany(),
        insert: (records) => prisma.episodeRosterScore.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyHistory', model: 'FanSurveyHistory', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyHistory.findMany(),
        wipe: () => prisma.fanSurveyHistory.deleteMany(),
        insert: (records) => prisma.fanSurveyHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'fanSurveyDataHistory', model: 'FanSurveyDataHistory', idColumn: 'id',
        fetchAll: () => prisma.fanSurveyDataHistory.findMany(),
        wipe: () => prisma.fanSurveyDataHistory.deleteMany(),
        insert: (records) => prisma.fanSurveyDataHistory.createMany({ data: records }),
    }),
    dumpTable({
        key: 'weeklySurveyResults', model: 'WeeklySurveyResult', idColumn: 'id',
        fetchAll: () => prisma.weeklySurveyResult.findMany(),
        wipe: () => prisma.weeklySurveyResult.deleteMany(),
        insert: (records) => prisma.weeklySurveyResult.createMany({ data: records }),
    }),
    dumpTable({
        key: 'workflowExecutionResults', model: 'WorkflowExecutionResults', idColumn: 'id',
        fetchAll: () => prisma.workflowExecutionResults.findMany(),
        wipe: () => prisma.workflowExecutionResults.deleteMany(),
        insert: (records) => prisma.workflowExecutionResults.createMany({ data: records }),
    }),
    dumpTable({
        key: 'workflowExecutions', model: 'WorkflowExecution', idColumn: null,
        fetchAll: () => prisma.workflowExecution.findMany(),
        wipe: () => prisma.workflowExecution.deleteMany(),
        insert: (records) => prisma.workflowExecution.createMany({
            data: records.map((r) => ({ ...r, steps: r.steps as Prisma.InputJsonValue })),
        }),
    }),
    dumpTable({
        key: 'jobLeases', model: 'JobLease', idColumn: null,
        fetchAll: () => prisma.jobLease.findMany(),
        wipe: () => prisma.jobLease.deleteMany(),
        insert: (records) => prisma.jobLease.createMany({ data: records }),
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

// Doc: Wipes every table and re-inserts records from a dump's `tables` object (the shape returned by
// Doc: buildDatabaseDump()). Covers every Prisma model, in DUMP_TABLES's foreign-key order: the wipe
// Doc: runs children first, the inserts parents first. A table missing from `tables` is restored
// Doc: empty, so restoring a backup taken before Membership, LeagueJoinRequest and
// Doc: WorkflowExecutionResults were added to dumps empties those three tables. Users are restored
// Doc: with a placeholder password ('RESTORE_PLACEHOLDER') since hashes are never included in dumps.
// Doc: Auto-increment sequences are reset afterward so new records don't collide with restored IDs.
// Doc: Shared by POST /admin/dump and POST /admin/restoreFromBackup.
export const restoreDatabaseFromDump = async (tables: RestoreDatabaseBody['tables']): Promise<void> => {
    // Placeholder hash for restored users — passwords were stripped from the dump.
    const ctx: RestoreContext = { placeholderPassword: await bcrypt.hash('RESTORE_PLACEHOLDER', 10) };

    // Wipe every table first, children before parents, to respect FK constraints.
    await prisma.$transaction([...DUMP_TABLES].reverse().map((t) => t.wipe()));

    logger.info('Admin.Service.ts: restoreDatabaseFromDump() - all tables wiped');

    // Re-insert each table, parents before children.
    for (const t of DUMP_TABLES) {
        await t.restore(tables, ctx);
    }

    // Reset auto-increment sequences so the next insert doesn't collide with restored IDs.
    // Identifiers come only from the hardcoded DUMP_TABLES list, never from the request.
    for (const t of DUMP_TABLES) {
        if (!t.idColumn) continue;
        await prisma.$executeRaw(Prisma.sql`SELECT setval(pg_get_serial_sequence(${`"${t.model}"`}, ${t.idColumn}), COALESCE((SELECT MAX(${Prisma.raw(`"${t.idColumn}"`)}) FROM ${Prisma.raw(`"${t.model}"`)}), 1))`);
    }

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
