// #117 migration test: runs 20261229120000_real_relations against a real Postgres.
// Not part of `npm test` or CI. Run it with:
//   MIGRATION_TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/postgres npm run test:migration
// The URL is any database on a server where the user may CREATE DATABASE; the test makes and drops its own.
import { execFileSync } from 'child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PrismaClient } from '@prisma/client';

jest.setTimeout(180_000);

const SERVER_URL = process.env.MIGRATION_TEST_DATABASE_URL;
const ROOT = path.resolve(__dirname, '../../..');
const MIGRATIONS = path.join(ROOT, 'prisma/migrations');
const NEW_MIGRATION = '20261229120000_real_relations';
const PRISMA = path.join(ROOT, 'node_modules/.bin/prisma');
const FIXTURE = path.join(__dirname, 'fixture.sql');

const describeIfDb = SERVER_URL ? describe : describe.skip;

const dbUrl = (name: string): string => {
    const url = new URL(SERVER_URL!);
    url.pathname = `/${name}`;
    return url.toString();
};

const admin = () => new PrismaClient({ datasourceUrl: SERVER_URL });

const createDb = async (name: string) => {
    const client = admin();
    await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    await client.$disconnect();
};

const dropDb = async (name: string) => {
    const client = admin();
    await client.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.$disconnect();
};

// Runs `prisma migrate deploy` with a copy of prisma/migrations: every migration before #117, plus #117
// itself when `withNew` is set. `extraSql` is appended to the #117 migration, to inject a late failure.
const deploy = (url: string, withNew: boolean, extraSql = ''): { ok: boolean; output: string } => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rpdr117-'));
    try {
        cpSync(path.join(ROOT, 'prisma/schema.prisma'), path.join(dir, 'schema.prisma'));
        cpSync(path.join(MIGRATIONS, 'migration_lock.toml'), path.join(dir, 'migrations/migration_lock.toml'));
        for (const m of readdirSync(MIGRATIONS).filter(m => /^\d{14}_/.test(m))) {
            if (m === NEW_MIGRATION && !withNew) continue;
            cpSync(path.join(MIGRATIONS, m), path.join(dir, 'migrations', m), { recursive: true });
        }
        if (extraSql) {
            const file = path.join(dir, 'migrations', NEW_MIGRATION, 'migration.sql');
            writeFileSync(file, readFileSync(file, 'utf8') + '\n' + extraSql + '\n');
        }
        const output = execFileSync(PRISMA, ['migrate', 'deploy', '--schema', path.join(dir, 'schema.prisma')], {
            env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', stdio: 'pipe',
        });
        return { ok: true, output };
    } catch (error) {
        const e = error as { stdout?: string; stderr?: string; message: string };
        return { ok: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}${e.message}` };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

const loadSql = (url: string, sql: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rpdr117-sql-'));
    const file = path.join(dir, 'data.sql');
    writeFileSync(file, sql);
    try {
        execFileSync(PRISMA, ['db', 'execute', '--url', url, '--file', file], { encoding: 'utf8', stdio: 'pipe' });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
};

// The database before #117, loaded with the fixture plus `extra` SQL.
const oldDatabase = async (name: string, extra = '') => {
    await createDb(name);
    const url = dbUrl(name);
    const before = deploy(url, false);
    if (!before.ok) throw new Error(`deploying the migrations before #117 failed:\n${before.output}`);
    loadSql(url, readFileSync(FIXTURE, 'utf8') + '\n' + extra);
    return url;
};

const tableExists = async (db: PrismaClient, table: string) =>
    (await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = '${table}'`))[0].n > 0;
const columnExists = async (db: PrismaClient, table: string, column: string) =>
    (await db.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = '${table}' AND column_name = '${column}'`))[0].n > 0;

// The database is still exactly as before #117: no new table, no dropped column, no changed row.
const expectUnchanged = async (url: string) => {
    const db = new PrismaClient({ datasourceUrl: url });
    try {
        expect(await tableExists(db, 'LeagueMember')).toBe(false);
        expect(await tableExists(db, 'RosterQueen')).toBe(false);
        expect(await columnExists(db, 'Roster', 'queens')).toBe(true);
        expect(await columnExists(db, 'League', 'users')).toBe(true);
        expect(await columnExists(db, 'League', 'ownerId')).toBe(false);
        expect(await db.$queryRawUnsafe(`SELECT queens FROM "Roster" WHERE "recordId" = 30`)).toEqual([{ queens: ['Bob', 'Shea'] }]);
    } finally {
        await db.$disconnect();
    }
};

describeIfDb('20261229120000_real_relations on a real database (#117)', () => {
    const CLEAN = 'rpdr117_migration_clean';
    let url: string;
    let db: PrismaClient;

    beforeAll(async () => {
        url = await oldDatabase(CLEAN);
        const result = deploy(url, true);
        if (!result.ok) throw new Error(`the #117 migration failed on the clean fixture:\n${result.output}`);
        db = new PrismaClient({ datasourceUrl: url });
    });

    afterAll(async () => {
        await db?.$disconnect();
        await dropDb(CLEAN);
    });

    const ids = async (sql: string) => (await db.$queryRawUnsafe<{ v: unknown }[]>(sql)).map(r => r.v);

    it('leaves no drift between the database and schema.prisma', () => {
        const out = execFileSync(PRISMA, ['migrate', 'diff', '--from-url', url, '--to-schema-datamodel', path.join(ROOT, 'prisma/schema.prisma'), '--exit-code'], {
            encoding: 'utf8', stdio: 'pipe',
        });
        // --exit-code fails the call on any difference; with none it prints this.
        expect(out).toMatch(/No difference detected/);
    });

    it('drops the string columns', async () => {
        for (const [table, column] of [['League', 'users'], ['League', 'owner'], ['League', 'franchise'], ['Roster', 'queens'],
            ['Roster', 'username'], ['Notification', 'destination'], ['EpisodeResult', 'maxiWinner'], ['Bracket', 'queens'],
            ['FanSurveyData', 'queenOfTheWeek'], ['EpisodeRosterScore', 'queens'], ['LeagueHistory', 'franchise']]) {
            expect([table, column, await columnExists(db, table, column)]).toEqual([table, column, false]);
        }
        // History rows keep their string snapshots.
        expect(await columnExists(db, 'LeagueHistory', 'users')).toBe(true);
        expect(await columnExists(db, 'RosterHistory', 'queens')).toBe(true);
    });

    it('makes every member a LeagueMember, in order, and adds an owner the users list left out', async () => {
        expect(await ids(`SELECT u.email AS v FROM "LeagueMember" m JOIN "User" u ON u.id = m."userId" WHERE m."leagueId" = 1 ORDER BY m."joinedAt"`))
            .toEqual(['ALICE@X.COM', 'BEN@X.COM']);
        expect(await ids(`SELECT u.email AS v FROM "LeagueMember" m JOIN "User" u ON u.id = m."userId" WHERE m."leagueId" = 2`))
            .toEqual(['CARA@X.COM']);
        expect(await ids(`SELECT "ownerId" AS v FROM "League" ORDER BY id`)).toEqual([1, 3]);
        expect(await ids(`SELECT "seasonId" AS v FROM "League" ORDER BY id`)).toEqual([10, 10]);
    });

    it('keeps roster, join request and adjustment queens in their order', async () => {
        expect(await ids(`SELECT q.name AS v FROM "RosterQueen" r JOIN "Queen" q ON q."queenId" = r."queenId" WHERE r."rosterId" = 30 ORDER BY r.position`))
            .toEqual(['Bob', 'Shea']);
        expect(await ids(`SELECT count(*)::int AS v FROM "RosterQueen" WHERE "rosterId" = 32`)).toEqual([0]);
        expect(await ids(`SELECT q.name AS v FROM "JoinRequestQueen" j JOIN "Queen" q ON q."queenId" = j."queenId" WHERE j."joinRequestId" = 40 ORDER BY j.position`))
            .toEqual(['Kandy', 'Naomi']);
        expect(await ids(`SELECT q.name AS v FROM "PointAdjustmentQueen" a JOIN "Queen" q ON q."queenId" = a."queenId" WHERE a."adjustmentId" = 70 ORDER BY a.position`))
            .toEqual(['Shea', 'Bob']);
        // An adjustment on an archived league finds its season through LeagueHistory.
        expect(await ids(`SELECT q.name AS v FROM "PointAdjustmentQueen" a JOIN "Queen" q ON q."queenId" = a."queenId" WHERE a."adjustmentId" = 71`))
            .toEqual(['Old One']);
        expect(await ids(`SELECT "leagueId" AS v FROM "PointAdjustment" ORDER BY id`)).toEqual([1, 900]);
    });

    it('links rosters, join requests and notifications to users, and drops a dangling join request link', async () => {
        expect(await ids(`SELECT "userId" AS v FROM "Roster" ORDER BY "recordId"`)).toEqual([1, 2, 3]);
        expect(await ids(`SELECT "leagueId" AS v FROM "Roster" ORDER BY "recordId"`)).toEqual([1, 1, 2]);
        expect(await ids(`SELECT "requesterId" AS v FROM "LeagueJoinRequest"`)).toEqual([3]);
        expect(await ids(`SELECT "recipientId" AS v FROM "Notification" ORDER BY "notifId"`)).toEqual([1, 2]);
        expect(await ids(`SELECT "joinRequestId" AS v FROM "Notification" ORDER BY "notifId"`)).toEqual([40, null]);
    });

    it('moves bracket membership onto the queens', async () => {
        expect(await ids(`SELECT name || ':' || coalesce("bracketId"::text, '-') AS v FROM "Queen" ORDER BY "queenId"`))
            .toEqual(['Shea:20', 'Bob:20', 'Naomi:21', 'Kandy:21', 'Old One:-']);
    });

    it('turns every survey and finale answer into a vote row', async () => {
        expect(await ids(`SELECT count(*)::int AS v FROM "FanSurveyVote" WHERE "responseId" = 81`)).toEqual([7]);
        // Ben left iconic and cringe empty: those get no row.
        expect(await ids(`SELECT v.category::text AS v FROM "FanSurveyVote" v WHERE "responseId" = 82 ORDER BY 1`))
            .toEqual(['BEST_DRESSED', 'BOTTOM_OF_THE_WEEK', 'LIP_SYNC_WINNER', 'QUEEN_OF_THE_WEEK', 'WORST_DRESSED']);
        expect(await ids(`SELECT q.name AS v FROM "FanSurveyVote" v JOIN "Queen" q ON q."queenId" = v."queenId" WHERE "responseId" = 81 AND category = 'ICONIC_MOMENT'`))
            .toEqual(['Bob']);
        expect(await ids(`SELECT count(*)::int AS v FROM "SeasonFinaleVote" WHERE "responseId" = 90`)).toEqual([7]);
        expect(await ids(`SELECT "submittedById" AS v FROM "FanSurveyData" ORDER BY id`)).toEqual([1, 2]);
    });

    it('rebuilds episode results by role and position, and the ledger as queen IDs', async () => {
        expect(await ids(`SELECT r.role::text || ':' || q.name || ':' || r.position AS v FROM "EpisodeResultQueen" r
                          JOIN "Queen" q ON q."queenId" = r."queenId" WHERE r."episodeResultId" = 110 ORDER BY r.role, r.position`))
            .toEqual(['MAXI_WINNER:Shea:1', 'MINI_WINNER:Bob:1', 'TOP:Shea:1', 'TOP:Bob:2', 'BOTTOM:Naomi:1', 'BOTTOM:Kandy:2',
                'LIP_SYNC_WINNER:Naomi:1', 'ELIMINATED:Kandy:1']);
        expect(await ids(`SELECT "bracketId" AS v FROM "EpisodeResult"`)).toEqual([20]);
        expect(await db.$queryRawUnsafe(`SELECT "episodeResultId", "queenIds" FROM "EpisodeRosterScore"`))
            .toEqual([{ episodeResultId: 110, queenIds: [101, 100] }]);
    });

    it('gives the history tables their season', async () => {
        for (const table of ['LeagueHistory', 'RosterHistory', 'FanSurveyHistory', 'FanSurveyDataHistory']) {
            expect(await ids(`SELECT "seasonId" AS v FROM "${table}"`)).toEqual([11]);
        }
    });

    it('refuses a second queen in a bracket by foreign key, and a duplicate queen name by unique key', async () => {
        await expect(db.$executeRawUnsafe(`UPDATE "Queen" SET "bracketId" = 999 WHERE "queenId" = 100`)).rejects.toThrow();
        await expect(db.$executeRawUnsafe(`INSERT INTO "Queen" ("seasonId", name, location) VALUES (10, 'Shea', 'x')`)).rejects.toThrow();
    });

    describe('the services return the same shapes as before #117', () => {
        let services: {
            league: typeof import('../../services/league.service');
            ops: typeof import('../../services/leagueOps.service');
            admin: typeof import('../../services/admin.service');
            adjust: typeof import('../../services/pointAdjustment.service');
            invite: typeof import('../../services/invite.service');
            prisma: PrismaClient;
        };

        beforeAll(async () => {
            process.env.DATABASE_URL = url;
            jest.resetModules();
            services = {
                league: await import('../../services/league.service'),
                ops: await import('../../services/leagueOps.service'),
                admin: await import('../../services/admin.service'),
                adjust: await import('../../services/pointAdjustment.service'),
                invite: await import('../../services/invite.service'),
                prisma: (await import('../../db/prisma.client')).default,
            };
        });

        afterAll(async () => {
            await services?.prisma.$disconnect();
        });

        it('getLeague and the league rosters', async () => {
            expect(await services.league.getLeague('Werk Room', 'USA', 19)).toMatchObject({
                id: 1, leagueName: 'Werk Room', franchise: 'USA', season: 19, owner: 'ALICE@X.COM',
                users: ['ALICE@X.COM', 'BEN@X.COM'], maxPlayers: 8, maxQueensPerTeam: 2, queenSelectionMode: 'OPEN',
            });
            const rosters = await services.ops.getAllRostersByLeague('ALICE@X.COM', { leagueName: 'Werk Room', franchise: 'USA', season: 19 });
            expect(rosters).toEqual([
                expect.objectContaining({ recordId: 30, username: 'ALICE@X.COM', queens: ['Bob', 'Shea'], currentPoints: 120, pointUpdates: [60, 60], displayName: 'Alice' }),
                expect.objectContaining({ recordId: 31, username: 'BEN@X.COM', queens: ['Naomi'], displayName: null }),
            ]);
        });

        it("an archived league's rosters", async () => {
            const rosters = await services.ops.getAllRostersByLeague('ALICE@X.COM', { leagueName: 'Old League', franchise: 'USA', season: 15 });
            expect(rosters).toEqual([expect.objectContaining({ originalRecordId: 9000, username: 'GONE@X.COM', franchise: 'USA', season: 15, queens: ['Old One'] })]);
        });

        it('episode history and tallied fan surveys', async () => {
            expect(await services.ops.getEpisodeHistory('USA', 19)).toEqual([expect.objectContaining({
                episode: 1, maxiWinner: ['Shea'], miniWinner: ['Bob'], topQueens: ['Shea', 'Bob'], safeQueens: [],
                bottomQueens: ['Naomi', 'Kandy'], lipSyncWinner: ['Naomi'], eliminated: ['Kandy'], bracketName: 'A',
            })]);
            expect(await services.ops.getTalliedFanSurveyResults('USA', 19)).toEqual([{
                episode: 1, queenOfTheWeek: ['Shea', 'Bob'], bottomOfTheWeek: ['Kandy'], lipSyncWinner: ['Bob'],
                bestDressed: ['Shea', 'Naomi'], worstDressed: ['Naomi', 'Kandy'], iconicMoment: ['Bob'], cringeMoment: ['Kandy'],
            }]);
        });

        it('a restore that breaks a foreign key changes nothing; a good one restores everything', async () => {
            const dump = await services.admin.buildDatabaseDump();
            const broken = {
                ...dump.tables,
                rosters: { records: dump.tables.rosters.records.map(r => (r.recordId === 31 ? { ...r, leagueId: 404 } : r)) },
            };
            await expect(services.admin.restoreDatabaseFromDump(broken)).rejects.toThrow();
            expect(await ids(`SELECT count(*)::int AS v FROM "League"`)).toEqual([2]);
            expect(await ids(`SELECT "leagueId" AS v FROM "Roster" ORDER BY "recordId"`)).toEqual([1, 1, 2]);

            await services.admin.restoreDatabaseFromDump(dump.tables);
            const again = await services.admin.buildDatabaseDump();
            for (const [key, table] of Object.entries(dump.tables)) {
                expect([key, (again.tables as unknown as Record<string, { count?: number }>)[key].count]).toEqual([key, table.count]);
            }
            expect(await services.league.getLeague('Werk Room', 'USA', 19)).toMatchObject({ users: ['ALICE@X.COM', 'BEN@X.COM'] });
        });

        // The paths below use raw SQL or write through relations, which the mocked suites can't check.
        it('league search counts members and leaves out the caller\'s leagues', async () => {
            const forBen = await services.league.searchAvailableLeagues({ email: 'ben@x.com', page: 1, pageSize: 20 });
            expect(forBen.total).toBe(1);
            expect(forBen.leagues).toEqual([expect.objectContaining({
                leagueName: 'Second', franchise: 'USA', season: 19, playerCount: 1, spotsLeft: 3, ownerDisplayName: 'Cara',
            })]);
            const filtered = await services.league.searchAvailableLeagues({ email: 'CARA@X.COM', q: 'werk', franchise: 'USA', season: 19, page: 1, pageSize: 20 });
            expect(filtered.leagues.map(l => [l.leagueName, l.playerCount])).toEqual([['Werk Room', 2]]);
        });

        it('scoring an episode, then rescoring it, keeps results, ledger and points consistent', async () => {
            const points = async () => ids(`SELECT "currentPoints" AS v FROM "Roster" ORDER BY "recordId"`);
            const before = await points();
            await services.ops.weeklyUpdate('USA', 19, 2, ['Bob'], false, [], ['Bob'], ['Naomi'], ['Shea', 'Kandy'], ['Kandy'], ['Shea'], 'A');
            expect(await ids(`SELECT status::text AS v FROM "Queen" WHERE name = 'Shea'`)).toEqual(['ELIMINATED']);
            const ledger = async () => ids(`SELECT s."rosterRecordId" || ':' || s.applied AS v FROM "EpisodeRosterScore" s
                JOIN "EpisodeResult" e ON e.id = s."episodeResultId" WHERE e.episode = 2 ORDER BY 1`);
            expect((await ledger()).length).toBe(3);

            const rescored = await services.ops.rescoreEpisode('USA', 19, 2, {
                maxiWinner: ['Shea'], isSnatchGame: false, miniWinner: [], topQueens: ['Shea'], safeQueens: ['Bob', 'Naomi'],
                bottomQueens: ['Kandy'], lipSyncWinner: [], eliminated: ['Kandy'], bracketName: 'A',
            });
            expect(rescored.length).toBe(3);
            expect(await ids(`SELECT name || ':' || status::text AS v FROM "Queen" WHERE name IN ('Shea', 'Kandy') ORDER BY name`))
                .toEqual(['Kandy:ELIMINATED', 'Shea:ACTIVE']);
            expect(await ids(`SELECT r.role::text || ':' || q.name AS v FROM "EpisodeResultQueen" r JOIN "Queen" q ON q."queenId" = r."queenId"
                JOIN "EpisodeResult" e ON e.id = r."episodeResultId" WHERE e.episode = 2 AND r.role IN ('MAXI_WINNER', 'ELIMINATED') ORDER BY 1`))
                .toEqual(['ELIMINATED:Kandy', 'MAXI_WINNER:Shea']);
            // Each roster's total is its total before episode 2 plus what the ledger says episode 2 applied.
            const applied = new Map((await ledger()).map(row => (row as string).split(':').map(Number) as [number, number]));
            const recordIds = await ids(`SELECT "recordId" AS v FROM "Roster" ORDER BY "recordId"`) as number[];
            expect(await points()).toEqual(recordIds.map((id, i) => (before[i] as number) + (applied.get(id) ?? 0)));
            expect(await ids(`SELECT "queenIds" AS v FROM "EpisodeRosterScore" s JOIN "EpisodeResult" e ON e.id = s."episodeResultId"
                WHERE e.episode = 2 AND s."rosterRecordId" = 30`)).toEqual([[101, 100]]);
        });

        it('a point adjustment applies to the rosters holding the queen, and undo reverses it', async () => {
            const points = async () => ids(`SELECT "currentPoints" AS v FROM "Roster" WHERE "leagueId" = 1 ORDER BY "recordId"`);
            const before = await points() as number[];
            const { adjustment, rosters } = await services.adjust.createPointAdjustment('alice@x.com', 1, 'Bonus', ['Shea'], 5);
            expect(adjustment).toMatchObject({ leagueId: 1, queens: ['Shea'], points: 5 });
            expect(rosters.map(r => r.recordId)).toEqual([30]);
            expect(await points()).toEqual([before[0] + 5, before[1]]);
            await services.adjust.undoPointAdjustment('ALICE@X.COM', adjustment.id);
            expect(await points()).toEqual(before);
        });

        it('joining by invite adds a member and a roster; the owner deleting the league cascades', async () => {
            await services.invite.joinByInvite('cara@x.com', 'invite-code', 'Team C2', ['Shea', 'Bob', 'Naomi', 'Kandy']);
            expect((await services.league.getLeague('Werk Room', 'USA', 19))?.users).toEqual(['ALICE@X.COM', 'BEN@X.COM', 'CARA@X.COM']);
            expect(await ids(`SELECT count(*)::int AS v FROM "RosterQueen" q JOIN "Roster" r ON r."recordId" = q."rosterId" WHERE r."userId" = 3 AND r."leagueId" = 1`))
                .toEqual([4]);
            // Cara's pending request for this league (40) is approved by the invite.
            expect(await ids(`SELECT status::text AS v FROM "LeagueJoinRequest" WHERE id = 40`)).toEqual(['APPROVED']);

            expect(await services.ops.deleteLeagueAsOwner('CARA@X.COM', { leagueName: 'Second', franchise: 'USA', season: 19 }))
                .toEqual({ deletedRosters: 1, deletedJoinRequests: 0 });
            expect(await ids(`SELECT count(*)::int AS v FROM "LeagueMember" WHERE "leagueId" = 2`)).toEqual([0]);
            expect(await ids(`SELECT count(*)::int AS v FROM "Roster" WHERE "leagueId" = 2`)).toEqual([0]);
        });

        it('ending and closing the season archives its leagues as strings and empties the live tables', async () => {
            await services.ops.endOfSeasonUpdate('USA', 19, 12, ['Shea'], ['Bob']);
            const closed = await services.ops.closeSeason('USA', 19);
            expect(closed).toMatchObject({ finale: 'scored', archivedLeagues: 1, archivedRosters: 3, archivedSurveys: 1, archivedSurveyResponses: 2 });
            expect(await db.$queryRawUnsafe(`SELECT "leagueName", owner, users, "seasonId" FROM "LeagueHistory" WHERE "originalLeagueId" = 1`))
                .toEqual([{ leagueName: 'Werk Room', owner: 'ALICE@X.COM', users: ['ALICE@X.COM', 'BEN@X.COM', 'CARA@X.COM'], seasonId: 10 }]);
            expect(await db.$queryRawUnsafe(`SELECT queens FROM "RosterHistory" WHERE "originalRecordId" = 30`)).toEqual([{ queens: ['Bob', 'Shea'] }]);
            for (const table of ['League', 'LeagueMember', 'Roster', 'RosterQueen', 'LeagueInvite', 'FanSurveyData', 'FanSurveyVote', 'EpisodeRosterScore']) {
                expect([table, await ids(`SELECT count(*)::int AS v FROM "${table}"`)]).toEqual([table, [0]]);
            }
            // The archived league's adjustments stay, and are still found through LeagueHistory.
            expect(await ids(`SELECT count(*)::int AS v FROM "PointAdjustment" WHERE "leagueId" = 1`)).toEqual([2]);
        });
    });
});

describeIfDb('the #117 migration changes nothing when it fails', () => {
    const DIRTY = 'rpdr117_migration_dirty';
    const LATE = 'rpdr117_migration_late';

    afterAll(async () => {
        await dropDb(DIRTY);
        await dropDb(LATE);
    });

    it('the preflight refuses a roster queen that is not a queen of the season', async () => {
        const url = await oldDatabase(DIRTY, `UPDATE "Roster" SET queens = ARRAY['Bob', 'Nobody'] WHERE "recordId" = 31;`);
        const result = deploy(url, true);

        expect(result.ok).toBe(false);
        expect(result.output).toContain('#117 preflight failed: roster queens that are not queens of the season');
        expect(result.output).toContain('31: Nobody');
        await expectUnchanged(url);
    });

    it('a failure after the drops rolls the whole migration back (one transaction)', async () => {
        const url = await oldDatabase(LATE);
        const result = deploy(url, true, 'SELECT 1 / 0;');

        expect(result.ok).toBe(false);
        expect(result.output).toMatch(/division by zero/);
        await expectUnchanged(url);
    });
});
