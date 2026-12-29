-- #117 relations audit: lists every row that would stop the 20261229120000_real_relations migration.
-- Run it against the database BEFORE deploying #117:
--     psql "$DATABASE_URL" -f scripts/relations-audit.sql
-- It writes only to temporary objects of its own session (pg_temp), so it changes nothing in the database.
-- An empty result means the migration's preflight will pass. Fix each listed row (or delete it), then run it again.
-- The checks are the migration's preflight block, copied verbatim: src/__tests__/relationsAudit.test.ts fails if
-- the two differ. The migration stops at the first failing check; this lists every offending row of every check.

CREATE TEMP TABLE relations_audit (label text, offending text);

CREATE FUNCTION pg_temp.relations_check(label text, q text) RETURNS void AS $fn$
BEGIN
    EXECUTE format('INSERT INTO relations_audit SELECT %L, x FROM (%s) AS t(x)', label, q);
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

SELECT label AS "check", offending AS "row" FROM relations_audit ORDER BY label, offending;
