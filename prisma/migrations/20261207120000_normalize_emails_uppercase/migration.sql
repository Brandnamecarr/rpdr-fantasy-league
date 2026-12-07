-- Issue #114: every email column stores emails trimmed and UPPERCASE (see src/util/email/normalizeEmail.ts).
-- League.users keeps its order; members listed twice in different case are merged.
-- Data-only migration: fixes rows written before the app normalized every email. Safe to rerun.
-- Rows whose normalized email would break a unique constraint are skipped, not merged, so this can't
-- fail a deploy. Find any left behind with the check query in the PR for #114.

-- User.email is @unique: skip a row if another user already has the same normalized email.
UPDATE "User" u SET "email" = UPPER(TRIM(u."email"))
WHERE u."email" <> UPPER(TRIM(u."email"))
  AND NOT EXISTS (SELECT 1 FROM "User" o WHERE o."id" <> u."id" AND UPPER(TRIM(o."email")) = UPPER(TRIM(u."email")));

UPDATE "League" SET "owner" = UPPER(TRIM("owner")) WHERE "owner" <> UPPER(TRIM("owner"));
UPDATE "League" SET "users" = ARRAY(
    SELECT e FROM (SELECT UPPER(TRIM(m)) AS e, MIN(i) AS first_i FROM unnest("users") WITH ORDINALITY AS t(m, i) GROUP BY 1) d ORDER BY first_i
)
WHERE EXISTS (SELECT 1 FROM unnest("users") AS m WHERE m <> UPPER(TRIM(m)));

UPDATE "LeagueHistory" SET "owner" = UPPER(TRIM("owner")) WHERE "owner" <> UPPER(TRIM("owner"));
UPDATE "LeagueHistory" SET "users" = ARRAY(
    SELECT e FROM (SELECT UPPER(TRIM(m)) AS e, MIN(i) AS first_i FROM unnest("users") WITH ORDINALITY AS t(m, i) GROUP BY 1) d ORDER BY first_i
)
WHERE EXISTS (SELECT 1 FROM unnest("users") AS m WHERE m <> UPPER(TRIM(m)));

UPDATE "Roster" SET "username" = UPPER(TRIM("username")) WHERE "username" <> UPPER(TRIM("username"));
UPDATE "RosterHistory" SET "username" = UPPER(TRIM("username")) WHERE "username" <> UPPER(TRIM("username"));

UPDATE "Notification" SET "destination" = UPPER(TRIM("destination")) WHERE "destination" <> UPPER(TRIM("destination"));
-- source is a sender label ('SERVER') or an email; only emails are normalized.
UPDATE "Notification" SET "source" = UPPER(TRIM("source")) WHERE "source" LIKE '%@%' AND "source" <> UPPER(TRIM("source"));

UPDATE "LeagueJoinRequest" SET "requester" = UPPER(TRIM("requester")) WHERE "requester" <> UPPER(TRIM("requester"));

-- FanSurveyData is @@unique([surveyId, submittedBy]).
UPDATE "FanSurveyData" f SET "submittedBy" = UPPER(TRIM(f."submittedBy"))
WHERE f."submittedBy" <> UPPER(TRIM(f."submittedBy"))
  AND NOT EXISTS (SELECT 1 FROM "FanSurveyData" o WHERE o."id" <> f."id" AND o."surveyId" = f."surveyId"
                  AND UPPER(TRIM(o."submittedBy")) = UPPER(TRIM(f."submittedBy")));

-- SeasonFinaleResponse is @@unique([franchise, season, submittedBy]).
UPDATE "SeasonFinaleResponse" s SET "submittedBy" = UPPER(TRIM(s."submittedBy"))
WHERE s."submittedBy" <> UPPER(TRIM(s."submittedBy"))
  AND NOT EXISTS (SELECT 1 FROM "SeasonFinaleResponse" o WHERE o."id" <> s."id" AND o."franchise" = s."franchise"
                  AND o."season" = s."season" AND UPPER(TRIM(o."submittedBy")) = UPPER(TRIM(s."submittedBy")));
