-- #117: replace string joins with real relations, in one migration.
-- Order: 1. preflight (raises before any change on data that can't convert), 2. add new tables and nullable
-- columns, 3. backfill from the strings, 4. constraints and indexes, 5. drop the strings.
-- The same checks run read-only from scripts/relations-audit.sql, to find and fix bad rows before deploying.

-- ───────── 1. Preflight ─────────
-- Each check is a query returning one text description per offending row. The first check with rows raises,
-- naming the count and an example, before anything is changed.
CREATE FUNCTION pg_temp.relations_check(label text, q text) RETURNS void AS $fn$
DECLARE n bigint; example text;
BEGIN
    EXECUTE format('SELECT count(*), min(x) FROM (%s) AS t(x)', q) INTO n, example;
    IF n > 0 THEN
        RAISE EXCEPTION '#117 preflight failed: % (% rows, e.g. %). Run scripts/relations-audit.sql, fix the rows, and redeploy. Nothing was changed.', label, n, example;
    END IF;
END $fn$ LANGUAGE plpgsql;

DO $preflight$
DECLARE t text;
BEGIN
    -- 1. Every (franchise, season) has an ActiveSeasons row
    FOREACH t IN ARRAY ARRAY['Queen','Bracket','League','Roster','LeagueJoinRequest','FanSurvey','FanSurveyData',
        'SeasonFinaleResponse','EpisodeResult','EpisodeRosterScore','WeeklySurveyResult','LeagueHistory',
        'RosterHistory','FanSurveyHistory','FanSurveyDataHistory'] LOOP
        PERFORM pg_temp.relations_check(format('%s rows whose franchise and season have no ActiveSeasons row', t), format(
            $q$SELECT DISTINCT x.franchise || ' ' || x.season FROM %I x
               WHERE NOT EXISTS (SELECT 1 FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season)$q$, t));
    END LOOP;

    -- 2. Queen names are unique within a season
    PERFORM pg_temp.relations_check('duplicate queen names in a season', $q$
        SELECT franchise || ' ' || season || ' ' || name FROM "Queen" GROUP BY franchise, season, name HAVING count(*) > 1$q$);

    -- 3. Every queen name used anywhere is a queen of that season
    PERFORM pg_temp.relations_check('roster queens that are not queens of the season', $q$
        SELECT r."recordId" || ': ' || n FROM "Roster" r CROSS JOIN LATERAL unnest(r.queens) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = r.franchise AND q.season = r.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('join request queens that are not queens of the season', $q$
        SELECT j.id || ': ' || n FROM "LeagueJoinRequest" j CROSS JOIN LATERAL unnest(j.queens) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = j.franchise AND q.season = j.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('bracket queens that are not queens of the season', $q$
        SELECT b."bracketId" || ': ' || n FROM "Bracket" b CROSS JOIN LATERAL unnest(b.queens) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = b.franchise AND q.season = b.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('point adjustment queens that are not queens of the league''s season', $q$
        SELECT a.id || ': ' || n FROM "PointAdjustment" a
        LEFT JOIN "League" l ON l.id = a."leagueId"
        LEFT JOIN "LeagueHistory" h ON h."originalLeagueId" = a."leagueId"
        CROSS JOIN LATERAL unnest(a.queens) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = COALESCE(l.franchise, h.franchise)
                          AND q.season = COALESCE(l.season, h.season) AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('episode result queens that are not queens of the season', $q$
        SELECT e.id || ': ' || n FROM "EpisodeResult" e
        CROSS JOIN LATERAL unnest(e."maxiWinner" || e."miniWinner" || e."topQueens" || e."safeQueens" || e."bottomQueens" || e."lipSyncWinner" || e.eliminated) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = e.franchise AND q.season = e.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('episode score ledger queens that are not queens of the season', $q$
        SELECT s.id || ': ' || n FROM "EpisodeRosterScore" s CROSS JOIN LATERAL unnest(s.queens) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = s.franchise AND q.season = s.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('fan survey votes for names that are not queens of the season', $q$
        SELECT d.id || ': ' || n FROM "FanSurveyData" d
        CROSS JOIN LATERAL unnest(ARRAY[d."queenOfTheWeek", d."bottomOfTheWeek", d."lipSyncWinner", d."bestDressed", d."worstDressed", d."iconicMoment", d."cringeMoment"]) AS n
        WHERE n IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = d.franchise AND q.season = d.season AND q.name = n)$q$);
    PERFORM pg_temp.relations_check('season finale votes for names that are not queens of the season', $q$
        SELECT f.id || ': ' || n FROM "SeasonFinaleResponse" f
        CROSS JOIN LATERAL unnest(ARRAY[f.winner, f."runnerUp", f."missCongeniality", f."bestDressed", f."fanFavorite", f."tradeOfTheSeason", f."mostImproved"]) AS n
        WHERE NOT EXISTS (SELECT 1 FROM "Queen" q WHERE q.franchise = f.franchise AND q.season = f.season AND q.name = n)$q$);

    -- 4. A queen is in at most one bracket of her season
    PERFORM pg_temp.relations_check('queens listed in more than one bracket', $q$
        SELECT b.franchise || ' ' || b.season || ' ' || n FROM "Bracket" b CROSS JOIN LATERAL unnest(b.queens) AS n
        GROUP BY b.franchise, b.season, n HAVING count(*) > 1$q$);

    -- 5. Every email has a User
    PERFORM pg_temp.relations_check('emails with no User account', $q$
        SELECT DISTINCT src || ': ' || email FROM (
            SELECT 'League.owner' AS src, owner AS email FROM "League"
            UNION ALL SELECT 'League.users', unnest(users) FROM "League"
            UNION ALL SELECT 'Roster.username', username FROM "Roster"
            UNION ALL SELECT 'LeagueJoinRequest.requester', requester FROM "LeagueJoinRequest"
            UNION ALL SELECT 'Notification.destination', destination FROM "Notification"
            UNION ALL SELECT 'FanSurveyData.submittedBy', "submittedBy" FROM "FanSurveyData"
            UNION ALL SELECT 'SeasonFinaleResponse.submittedBy', "submittedBy" FROM "SeasonFinaleResponse"
        ) e WHERE NOT EXISTS (SELECT 1 FROM "User" u WHERE u.email = e.email)$q$);

    -- 6. Rosters, join requests and invites belong to an existing league; a roster's user is a member (or the owner)
    PERFORM pg_temp.relations_check('rosters whose league does not exist', $q$
        SELECT r."recordId" || ': ' || r."leagueName" FROM "Roster" r WHERE NOT EXISTS (
            SELECT 1 FROM "League" l WHERE l.franchise = r.franchise AND l.season = r.season AND l."leagueName" = r."leagueName")$q$);
    PERFORM pg_temp.relations_check('rosters whose user is not a member of the league', $q$
        SELECT r."recordId" || ': ' || r.username FROM "Roster" r
        JOIN "League" l ON l.franchise = r.franchise AND l.season = r.season AND l."leagueName" = r."leagueName"
        WHERE r.username <> l.owner AND NOT (r.username = ANY(l.users))$q$);
    PERFORM pg_temp.relations_check('join requests whose league does not exist', $q$
        SELECT j.id || ': ' || j."leagueName" FROM "LeagueJoinRequest" j WHERE NOT EXISTS (
            SELECT 1 FROM "League" l WHERE l.franchise = j.franchise AND l.season = j.season AND l."leagueName" = j."leagueName")$q$);
    PERFORM pg_temp.relations_check('invite links whose league does not exist', $q$
        SELECT i.id || ': league ' || i."leagueId" FROM "LeagueInvite" i WHERE NOT EXISTS (SELECT 1 FROM "League" l WHERE l.id = i."leagueId")$q$);

    -- 7. No name repeated inside one list
    PERFORM pg_temp.relations_check('repeated names inside one list', $q$
        SELECT src FROM (
            SELECT 'Roster ' || "recordId" AS src FROM "Roster" WHERE cardinality(queens) <> (SELECT count(DISTINCT x) FROM unnest(queens) x)
            UNION ALL SELECT 'LeagueJoinRequest ' || id FROM "LeagueJoinRequest" WHERE cardinality(queens) <> (SELECT count(DISTINCT x) FROM unnest(queens) x)
            UNION ALL SELECT 'PointAdjustment ' || id FROM "PointAdjustment" WHERE cardinality(queens) <> (SELECT count(DISTINCT x) FROM unnest(queens) x)
            UNION ALL SELECT 'League ' || id || ' users' FROM "League" WHERE cardinality(users) <> (SELECT count(DISTINCT x) FROM unnest(users) x)
            UNION ALL SELECT 'EpisodeResult ' || id FROM "EpisodeResult" WHERE
                   cardinality("maxiWinner") <> (SELECT count(DISTINCT x) FROM unnest("maxiWinner") x)
                OR cardinality("miniWinner") <> (SELECT count(DISTINCT x) FROM unnest("miniWinner") x)
                OR cardinality("topQueens") <> (SELECT count(DISTINCT x) FROM unnest("topQueens") x)
                OR cardinality("safeQueens") <> (SELECT count(DISTINCT x) FROM unnest("safeQueens") x)
                OR cardinality("bottomQueens") <> (SELECT count(DISTINCT x) FROM unnest("bottomQueens") x)
                OR cardinality("lipSyncWinner") <> (SELECT count(DISTINCT x) FROM unnest("lipSyncWinner") x)
                OR cardinality(eliminated) <> (SELECT count(DISTINCT x) FROM unnest(eliminated) x)
        ) d$q$);

    -- 8. Ledger rows point at an existing episode result and roster; an episode result's bracket exists
    PERFORM pg_temp.relations_check('episode score ledger rows with no episode result or roster', $q$
        SELECT s.id::text FROM "EpisodeRosterScore" s
        WHERE NOT EXISTS (SELECT 1 FROM "EpisodeResult" e WHERE e.franchise = s.franchise AND e.season = s.season AND e.episode = s.episode)
           OR NOT EXISTS (SELECT 1 FROM "Roster" r WHERE r."recordId" = s."rosterRecordId")$q$);
    PERFORM pg_temp.relations_check('episode results whose bracket does not exist', $q$
        SELECT e.id || ': ' || e."bracketName" FROM "EpisodeResult" e WHERE e."bracketName" IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM "Bracket" b WHERE b.franchise = e.franchise AND b.season = e.season AND b."bracketName" = e."bracketName")$q$);

    -- 9. Point adjustments belong to a live or archived league
    PERFORM pg_temp.relations_check('point adjustments whose league is neither live nor archived', $q$
        SELECT a.id || ': league ' || a."leagueId" FROM "PointAdjustment" a
        WHERE NOT EXISTS (SELECT 1 FROM "League" l WHERE l.id = a."leagueId")
          AND NOT EXISTS (SELECT 1 FROM "LeagueHistory" h WHERE h."originalLeagueId" = a."leagueId")$q$);
END $preflight$;

-- ───────── 2. New enums, tables and nullable columns ─────────
CREATE TYPE "FanSurveyCategory" AS ENUM ('QUEEN_OF_THE_WEEK', 'BOTTOM_OF_THE_WEEK', 'LIP_SYNC_WINNER', 'BEST_DRESSED', 'WORST_DRESSED', 'ICONIC_MOMENT', 'CRINGE_MOMENT');
CREATE TYPE "EpisodeRole" AS ENUM ('MAXI_WINNER', 'MINI_WINNER', 'TOP', 'SAFE', 'BOTTOM', 'LIP_SYNC_WINNER', 'ELIMINATED');
CREATE TYPE "SeasonFinaleCategory" AS ENUM ('WINNER', 'RUNNER_UP', 'MISS_CONGENIALITY', 'BEST_DRESSED', 'FAN_FAVORITE', 'TRADE_OF_THE_SEASON', 'MOST_IMPROVED');

CREATE TABLE "LeagueMember" (
    "leagueId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeagueMember_pkey" PRIMARY KEY ("leagueId","userId")
);
CREATE TABLE "RosterQueen" (
    "rosterId" INTEGER NOT NULL,
    "queenId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "RosterQueen_pkey" PRIMARY KEY ("rosterId","queenId")
);
CREATE TABLE "JoinRequestQueen" (
    "joinRequestId" INTEGER NOT NULL,
    "queenId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "JoinRequestQueen_pkey" PRIMARY KEY ("joinRequestId","queenId")
);
CREATE TABLE "PointAdjustmentQueen" (
    "adjustmentId" INTEGER NOT NULL,
    "queenId" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "PointAdjustmentQueen_pkey" PRIMARY KEY ("adjustmentId","queenId")
);
CREATE TABLE "FanSurveyVote" (
    "responseId" INTEGER NOT NULL,
    "category" "FanSurveyCategory" NOT NULL,
    "queenId" INTEGER NOT NULL,
    CONSTRAINT "FanSurveyVote_pkey" PRIMARY KEY ("responseId","category")
);
CREATE TABLE "EpisodeResultQueen" (
    "episodeResultId" INTEGER NOT NULL,
    "queenId" INTEGER NOT NULL,
    "role" "EpisodeRole" NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "EpisodeResultQueen_pkey" PRIMARY KEY ("episodeResultId","queenId","role")
);
CREATE TABLE "SeasonFinaleVote" (
    "responseId" INTEGER NOT NULL,
    "category" "SeasonFinaleCategory" NOT NULL,
    "queenId" INTEGER NOT NULL,
    CONSTRAINT "SeasonFinaleVote_pkey" PRIMARY KEY ("responseId","category")
);

ALTER TABLE "Queen" ADD COLUMN "seasonId" INTEGER, ADD COLUMN "bracketId" INTEGER;
ALTER TABLE "Bracket" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "League" ADD COLUMN "seasonId" INTEGER, ADD COLUMN "ownerId" INTEGER;
ALTER TABLE "Roster" ADD COLUMN "leagueId" INTEGER, ADD COLUMN "userId" INTEGER;
ALTER TABLE "LeagueJoinRequest" ADD COLUMN "leagueId" INTEGER, ADD COLUMN "requesterId" INTEGER;
ALTER TABLE "Notification" ADD COLUMN "recipientId" INTEGER;
ALTER TABLE "FanSurvey" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "FanSurveyData" ADD COLUMN "submittedById" INTEGER;
ALTER TABLE "SeasonFinaleResponse" ADD COLUMN "seasonId" INTEGER, ADD COLUMN "submittedById" INTEGER;
ALTER TABLE "EpisodeResult" ADD COLUMN "seasonId" INTEGER, ADD COLUMN "bracketId" INTEGER;
ALTER TABLE "EpisodeRosterScore" ADD COLUMN "episodeResultId" INTEGER, ADD COLUMN "queenIds" INTEGER[];
ALTER TABLE "WeeklySurveyResult" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "LeagueHistory" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "RosterHistory" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "FanSurveyHistory" ADD COLUMN "seasonId" INTEGER;
ALTER TABLE "FanSurveyDataHistory" ADD COLUMN "seasonId" INTEGER;

-- ───────── 3. Backfill ─────────
-- Seasons
UPDATE "Queen" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "Bracket" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "League" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "FanSurvey" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "SeasonFinaleResponse" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "EpisodeResult" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "WeeklySurveyResult" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "LeagueHistory" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "RosterHistory" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "FanSurveyHistory" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;
UPDATE "FanSurveyDataHistory" x SET "seasonId" = s."seasonId" FROM "ActiveSeasons" s WHERE s.franchise = x.franchise AND s.season = x.season;

-- Brackets: Bracket.queens[] → Queen.bracketId
UPDATE "Queen" q SET "bracketId" = b."bracketId" FROM "Bracket" b WHERE b."seasonId" = q."seasonId" AND q.name = ANY(b.queens);

-- Leagues: owner and members, in League.users[] order; the owner is always a member
UPDATE "League" l SET "ownerId" = u.id FROM "User" u WHERE u.email = l.owner;
INSERT INTO "LeagueMember" ("leagueId", "userId", "joinedAt")
SELECT l.id, u.id, l."createdAt" + m.ord * interval '1 millisecond'
FROM "League" l CROSS JOIN LATERAL unnest(l.users) WITH ORDINALITY AS m(email, ord)
JOIN "User" u ON u.email = m.email;
INSERT INTO "LeagueMember" ("leagueId", "userId", "joinedAt")
SELECT l.id, l."ownerId", l."createdAt" FROM "League" l
ON CONFLICT ("leagueId", "userId") DO NOTHING;

-- Rosters and their queens, in pick order
UPDATE "Roster" r SET "leagueId" = l.id
FROM "League" l WHERE l.franchise = r.franchise AND l.season = r.season AND l."leagueName" = r."leagueName";
UPDATE "Roster" r SET "userId" = u.id FROM "User" u WHERE u.email = r.username;
INSERT INTO "RosterQueen" ("rosterId", "queenId", "position")
SELECT r."recordId", q."queenId", p.ord
FROM "Roster" r JOIN "League" l ON l.id = r."leagueId"
CROSS JOIN LATERAL unnest(r.queens) WITH ORDINALITY AS p(name, ord)
JOIN "Queen" q ON q."seasonId" = l."seasonId" AND q.name = p.name;

-- Join requests and their queens
UPDATE "LeagueJoinRequest" j SET "leagueId" = l.id
FROM "League" l WHERE l.franchise = j.franchise AND l.season = j.season AND l."leagueName" = j."leagueName";
UPDATE "LeagueJoinRequest" j SET "requesterId" = u.id FROM "User" u WHERE u.email = j.requester;
INSERT INTO "JoinRequestQueen" ("joinRequestId", "queenId", "position")
SELECT j.id, q."queenId", p.ord
FROM "LeagueJoinRequest" j JOIN "League" l ON l.id = j."leagueId"
CROSS JOIN LATERAL unnest(j.queens) WITH ORDINALITY AS p(name, ord)
JOIN "Queen" q ON q."seasonId" = l."seasonId" AND q.name = p.name;

-- Point adjustments: queens resolve through the live league's season, or the archived league's
INSERT INTO "PointAdjustmentQueen" ("adjustmentId", "queenId", "position")
SELECT a.id, q."queenId", p.ord
FROM "PointAdjustment" a
LEFT JOIN "League" l ON l.id = a."leagueId"
LEFT JOIN "LeagueHistory" h ON h."originalLeagueId" = a."leagueId"
CROSS JOIN LATERAL unnest(a.queens) WITH ORDINALITY AS p(name, ord)
JOIN "Queen" q ON q."seasonId" = COALESCE(l."seasonId", h."seasonId") AND q.name = p.name;

-- Notifications: recipient by email; a join request link that points nowhere is cleared
UPDATE "Notification" n SET "recipientId" = u.id FROM "User" u WHERE u.email = n.destination;
UPDATE "Notification" n SET "joinRequestId" = NULL
WHERE n."joinRequestId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "LeagueJoinRequest" j WHERE j.id = n."joinRequestId");

-- Fan survey responses: submitter, and one vote row per answered category
UPDATE "FanSurveyData" d SET "submittedById" = u.id FROM "User" u WHERE u.email = d."submittedBy";
INSERT INTO "FanSurveyVote" ("responseId", "category", "queenId")
SELECT d.id, v.category::"FanSurveyCategory", q."queenId"
FROM "FanSurveyData" d JOIN "FanSurvey" s ON s.id = d."surveyId"
CROSS JOIN LATERAL (VALUES
    ('QUEEN_OF_THE_WEEK', d."queenOfTheWeek"), ('BOTTOM_OF_THE_WEEK', d."bottomOfTheWeek"),
    ('LIP_SYNC_WINNER', d."lipSyncWinner"), ('BEST_DRESSED', d."bestDressed"), ('WORST_DRESSED', d."worstDressed"),
    ('ICONIC_MOMENT', d."iconicMoment"), ('CRINGE_MOMENT', d."cringeMoment")
) AS v(category, name)
JOIN "Queen" q ON q."seasonId" = s."seasonId" AND q.name = v.name;

-- Season finale responses
UPDATE "SeasonFinaleResponse" f SET "submittedById" = u.id FROM "User" u WHERE u.email = f."submittedBy";
INSERT INTO "SeasonFinaleVote" ("responseId", "category", "queenId")
SELECT f.id, v.category::"SeasonFinaleCategory", q."queenId"
FROM "SeasonFinaleResponse" f
CROSS JOIN LATERAL (VALUES
    ('WINNER', f.winner), ('RUNNER_UP', f."runnerUp"), ('MISS_CONGENIALITY', f."missCongeniality"),
    ('BEST_DRESSED', f."bestDressed"), ('FAN_FAVORITE', f."fanFavorite"),
    ('TRADE_OF_THE_SEASON', f."tradeOfTheSeason"), ('MOST_IMPROVED', f."mostImproved")
) AS v(category, name)
JOIN "Queen" q ON q."seasonId" = f."seasonId" AND q.name = v.name;

-- Episode results: bracket, and one row per queen per role, in entry order
UPDATE "EpisodeResult" e SET "bracketId" = b."bracketId"
FROM "Bracket" b WHERE b."seasonId" = e."seasonId" AND b."bracketName" = e."bracketName";
INSERT INTO "EpisodeResultQueen" ("episodeResultId", "queenId", "role", "position")
SELECT e.id, q."queenId", v.role::"EpisodeRole", p.ord
FROM "EpisodeResult" e
CROSS JOIN LATERAL (VALUES
    ('MAXI_WINNER', e."maxiWinner"), ('MINI_WINNER', e."miniWinner"), ('TOP', e."topQueens"),
    ('SAFE', e."safeQueens"), ('BOTTOM', e."bottomQueens"), ('LIP_SYNC_WINNER', e."lipSyncWinner"),
    ('ELIMINATED', e.eliminated)
) AS v(role, names)
CROSS JOIN LATERAL unnest(v.names) WITH ORDINALITY AS p(name, ord)
JOIN "Queen" q ON q."seasonId" = e."seasonId" AND q.name = p.name;

-- Episode score ledger: its episode result, and the queens it scored as IDs (in order)
UPDATE "EpisodeRosterScore" s SET "episodeResultId" = e.id
FROM "EpisodeResult" e WHERE e.franchise = s.franchise AND e.season = s.season AND e.episode = s.episode;
UPDATE "EpisodeRosterScore" s SET "queenIds" = ARRAY(
    SELECT q."queenId" FROM unnest(s.queens) WITH ORDINALITY AS p(name, ord)
    JOIN "EpisodeResult" e ON e.id = s."episodeResultId"
    JOIN "Queen" q ON q."seasonId" = e."seasonId" AND q.name = p.name
    ORDER BY p.ord);

-- ───────── 4. Constraints and indexes ─────────
ALTER TABLE "FanSurveyData" DROP CONSTRAINT "FanSurveyData_surveyId_fkey";

DROP INDEX "Bracket_franchise_season_bracketName_key";
DROP INDEX "EpisodeResult_franchise_season_episode_key";
DROP INDEX "EpisodeRosterScore_franchise_season_episode_rosterRecordId_key";
DROP INDEX "FanSurvey_franchise_season_episode_key";
DROP INDEX "FanSurveyData_surveyId_submittedBy_key";
DROP INDEX "FanSurveyDataHistory_franchise_season_idx";
DROP INDEX "FanSurveyHistory_franchise_season_episode_key";
DROP INDEX "League_franchise_season_leagueName_key";
DROP INDEX "LeagueHistory_franchise_season_idx";
DROP INDEX "LeagueJoinRequest_leagueName_franchise_season_idx";
DROP INDEX "LeagueJoinRequest_requester_idx";
DROP INDEX "Notification_destination_idx";
DROP INDEX "Notification_destination_resolved_idx";
DROP INDEX "Roster_franchise_season_leagueName_username_key";
DROP INDEX "RosterHistory_franchise_season_idx";
DROP INDEX "SeasonFinaleResponse_franchise_season_submittedBy_key";
DROP INDEX "WeeklySurveyResult_franchise_season_episode_key";

ALTER TABLE "Queen" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "Bracket" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "League" ALTER COLUMN "seasonId" SET NOT NULL, ALTER COLUMN "ownerId" SET NOT NULL;
ALTER TABLE "Roster" ALTER COLUMN "leagueId" SET NOT NULL, ALTER COLUMN "userId" SET NOT NULL;
ALTER TABLE "LeagueJoinRequest" ALTER COLUMN "leagueId" SET NOT NULL, ALTER COLUMN "requesterId" SET NOT NULL;
ALTER TABLE "Notification" ALTER COLUMN "recipientId" SET NOT NULL;
ALTER TABLE "FanSurvey" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "FanSurveyData" ALTER COLUMN "submittedById" SET NOT NULL;
ALTER TABLE "SeasonFinaleResponse" ALTER COLUMN "seasonId" SET NOT NULL, ALTER COLUMN "submittedById" SET NOT NULL;
ALTER TABLE "EpisodeResult" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "EpisodeRosterScore" ALTER COLUMN "episodeResultId" SET NOT NULL;
ALTER TABLE "WeeklySurveyResult" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "LeagueHistory" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "RosterHistory" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "FanSurveyHistory" ALTER COLUMN "seasonId" SET NOT NULL;
ALTER TABLE "FanSurveyDataHistory" ALTER COLUMN "seasonId" SET NOT NULL;

CREATE INDEX "LeagueMember_userId_idx" ON "LeagueMember"("userId");
CREATE INDEX "RosterQueen_queenId_idx" ON "RosterQueen"("queenId");
CREATE INDEX "FanSurveyVote_queenId_idx" ON "FanSurveyVote"("queenId");
CREATE INDEX "EpisodeResultQueen_queenId_idx" ON "EpisodeResultQueen"("queenId");
CREATE INDEX "SeasonFinaleVote_queenId_idx" ON "SeasonFinaleVote"("queenId");
CREATE UNIQUE INDEX "Bracket_seasonId_bracketName_key" ON "Bracket"("seasonId", "bracketName");
CREATE UNIQUE INDEX "EpisodeResult_seasonId_episode_key" ON "EpisodeResult"("seasonId", "episode");
CREATE INDEX "EpisodeRosterScore_rosterRecordId_idx" ON "EpisodeRosterScore"("rosterRecordId");
CREATE UNIQUE INDEX "EpisodeRosterScore_episodeResultId_rosterRecordId_key" ON "EpisodeRosterScore"("episodeResultId", "rosterRecordId");
CREATE UNIQUE INDEX "FanSurvey_seasonId_episode_key" ON "FanSurvey"("seasonId", "episode");
CREATE UNIQUE INDEX "FanSurveyData_surveyId_submittedById_key" ON "FanSurveyData"("surveyId", "submittedById");
CREATE INDEX "FanSurveyDataHistory_seasonId_idx" ON "FanSurveyDataHistory"("seasonId");
CREATE UNIQUE INDEX "FanSurveyHistory_seasonId_episode_key" ON "FanSurveyHistory"("seasonId", "episode");
CREATE INDEX "League_ownerId_idx" ON "League"("ownerId");
CREATE UNIQUE INDEX "League_seasonId_leagueName_key" ON "League"("seasonId", "leagueName");
CREATE INDEX "LeagueHistory_seasonId_idx" ON "LeagueHistory"("seasonId");
CREATE INDEX "LeagueJoinRequest_leagueId_idx" ON "LeagueJoinRequest"("leagueId");
CREATE INDEX "LeagueJoinRequest_requesterId_idx" ON "LeagueJoinRequest"("requesterId");
CREATE INDEX "Notification_recipientId_idx" ON "Notification"("recipientId");
CREATE INDEX "Notification_recipientId_resolved_idx" ON "Notification"("recipientId", "resolved");
CREATE UNIQUE INDEX "Queen_seasonId_name_key" ON "Queen"("seasonId", "name");
CREATE INDEX "Roster_userId_idx" ON "Roster"("userId");
CREATE UNIQUE INDEX "Roster_leagueId_userId_key" ON "Roster"("leagueId", "userId");
CREATE INDEX "RosterHistory_seasonId_idx" ON "RosterHistory"("seasonId");
CREATE UNIQUE INDEX "SeasonFinaleResponse_seasonId_submittedById_key" ON "SeasonFinaleResponse"("seasonId", "submittedById");
CREATE UNIQUE INDEX "WeeklySurveyResult_seasonId_episode_key" ON "WeeklySurveyResult"("seasonId", "episode");

ALTER TABLE "League" ADD CONSTRAINT "League_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "League" ADD CONSTRAINT "League_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LeagueMember" ADD CONSTRAINT "LeagueMember_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeagueMember" ADD CONSTRAINT "LeagueMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Roster" ADD CONSTRAINT "Roster_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Roster" ADD CONSTRAINT "Roster_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Roster" ADD CONSTRAINT "Roster_leagueId_userId_fkey" FOREIGN KEY ("leagueId", "userId") REFERENCES "LeagueMember"("leagueId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RosterQueen" ADD CONSTRAINT "RosterQueen_rosterId_fkey" FOREIGN KEY ("rosterId") REFERENCES "Roster"("recordId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RosterQueen" ADD CONSTRAINT "RosterQueen_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_joinRequestId_fkey" FOREIGN KEY ("joinRequestId") REFERENCES "LeagueJoinRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "LeagueJoinRequest" ADD CONSTRAINT "LeagueJoinRequest_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeagueJoinRequest" ADD CONSTRAINT "LeagueJoinRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "JoinRequestQueen" ADD CONSTRAINT "JoinRequestQueen_joinRequestId_fkey" FOREIGN KEY ("joinRequestId") REFERENCES "LeagueJoinRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "JoinRequestQueen" ADD CONSTRAINT "JoinRequestQueen_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LeagueInvite" ADD CONSTRAINT "LeagueInvite_leagueId_fkey" FOREIGN KEY ("leagueId") REFERENCES "League"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PointAdjustmentQueen" ADD CONSTRAINT "PointAdjustmentQueen_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "PointAdjustment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PointAdjustmentQueen" ADD CONSTRAINT "PointAdjustmentQueen_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Queen" ADD CONSTRAINT "Queen_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Queen" ADD CONSTRAINT "Queen_bracketId_fkey" FOREIGN KEY ("bracketId") REFERENCES "Bracket"("bracketId") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Bracket" ADD CONSTRAINT "Bracket_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FanSurvey" ADD CONSTRAINT "FanSurvey_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FanSurveyData" ADD CONSTRAINT "FanSurveyData_surveyId_fkey" FOREIGN KEY ("surveyId") REFERENCES "FanSurvey"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FanSurveyData" ADD CONSTRAINT "FanSurveyData_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FanSurveyVote" ADD CONSTRAINT "FanSurveyVote_responseId_fkey" FOREIGN KEY ("responseId") REFERENCES "FanSurveyData"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FanSurveyVote" ADD CONSTRAINT "FanSurveyVote_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpisodeResult" ADD CONSTRAINT "EpisodeResult_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpisodeResult" ADD CONSTRAINT "EpisodeResult_bracketId_fkey" FOREIGN KEY ("bracketId") REFERENCES "Bracket"("bracketId") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "EpisodeResultQueen" ADD CONSTRAINT "EpisodeResultQueen_episodeResultId_fkey" FOREIGN KEY ("episodeResultId") REFERENCES "EpisodeResult"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EpisodeResultQueen" ADD CONSTRAINT "EpisodeResultQueen_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EpisodeRosterScore" ADD CONSTRAINT "EpisodeRosterScore_episodeResultId_fkey" FOREIGN KEY ("episodeResultId") REFERENCES "EpisodeResult"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EpisodeRosterScore" ADD CONSTRAINT "EpisodeRosterScore_rosterRecordId_fkey" FOREIGN KEY ("rosterRecordId") REFERENCES "Roster"("recordId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WeeklySurveyResult" ADD CONSTRAINT "WeeklySurveyResult_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SeasonFinaleResponse" ADD CONSTRAINT "SeasonFinaleResponse_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SeasonFinaleResponse" ADD CONSTRAINT "SeasonFinaleResponse_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SeasonFinaleVote" ADD CONSTRAINT "SeasonFinaleVote_responseId_fkey" FOREIGN KEY ("responseId") REFERENCES "SeasonFinaleResponse"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SeasonFinaleVote" ADD CONSTRAINT "SeasonFinaleVote_queenId_fkey" FOREIGN KEY ("queenId") REFERENCES "Queen"("queenId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LeagueHistory" ADD CONSTRAINT "LeagueHistory_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RosterHistory" ADD CONSTRAINT "RosterHistory_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FanSurveyHistory" ADD CONSTRAINT "FanSurveyHistory_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FanSurveyDataHistory" ADD CONSTRAINT "FanSurveyDataHistory_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "ActiveSeasons"("seasonId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ───────── 5. Drop the strings ─────────
ALTER TABLE "Queen" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "Bracket" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "queens";
ALTER TABLE "League" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "owner", DROP COLUMN "users";
ALTER TABLE "Roster" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "leagueName", DROP COLUMN "username", DROP COLUMN "queens";
ALTER TABLE "LeagueJoinRequest" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "leagueName", DROP COLUMN "requester", DROP COLUMN "queens";
ALTER TABLE "PointAdjustment" DROP COLUMN "queens";
ALTER TABLE "Notification" DROP COLUMN "destination";
ALTER TABLE "FanSurvey" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "FanSurveyData" DROP COLUMN "submittedBy", DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "episode",
    DROP COLUMN "queenOfTheWeek", DROP COLUMN "bottomOfTheWeek", DROP COLUMN "lipSyncWinner", DROP COLUMN "bestDressed",
    DROP COLUMN "worstDressed", DROP COLUMN "iconicMoment", DROP COLUMN "cringeMoment";
ALTER TABLE "SeasonFinaleResponse" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "submittedBy",
    DROP COLUMN "winner", DROP COLUMN "runnerUp", DROP COLUMN "missCongeniality", DROP COLUMN "bestDressed",
    DROP COLUMN "fanFavorite", DROP COLUMN "tradeOfTheSeason", DROP COLUMN "mostImproved";
ALTER TABLE "EpisodeResult" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "bracketName",
    DROP COLUMN "maxiWinner", DROP COLUMN "miniWinner", DROP COLUMN "topQueens", DROP COLUMN "safeQueens",
    DROP COLUMN "bottomQueens", DROP COLUMN "lipSyncWinner", DROP COLUMN "eliminated";
ALTER TABLE "EpisodeRosterScore" DROP COLUMN "franchise", DROP COLUMN "season", DROP COLUMN "episode", DROP COLUMN "queens";
ALTER TABLE "WeeklySurveyResult" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "LeagueHistory" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "RosterHistory" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "FanSurveyHistory" DROP COLUMN "franchise", DROP COLUMN "season";
ALTER TABLE "FanSurveyDataHistory" DROP COLUMN "franchise", DROP COLUMN "season";
