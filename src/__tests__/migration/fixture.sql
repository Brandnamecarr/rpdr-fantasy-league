-- #117 migration test fixture, in the shape before 20261229120000_real_relations: every link is a string.
-- USA 19 is live (with brackets); USA 15 is archived (history tables only). Order inside each list matters:
-- the test checks the migration keeps it.

INSERT INTO "User" (id, email, password, "displayName") VALUES
    (1, 'ALICE@X.COM', 'x', 'Alice'),
    (2, 'BEN@X.COM', 'x', NULL),
    (3, 'CARA@X.COM', 'x', 'Cara');
INSERT INTO "Membership" (id, "userId", "hasActiveMembership") VALUES (1, 1, true);

INSERT INTO "ActiveSeasons" ("seasonId", franchise, season, "activityStatus", "isUsingBrackets", "bracketCount") VALUES
    (10, 'USA', 19, 'ACTIVE', true, 2),
    (11, 'USA', 15, 'INACTIVE', false, NULL);

INSERT INTO "Queen" ("queenId", franchise, season, name, status, location) VALUES
    (100, 'USA', 19, 'Shea', 'ACTIVE', 'Chicago'),
    (101, 'USA', 19, 'Bob', 'ACTIVE', 'NYC'),
    (102, 'USA', 19, 'Naomi', 'ACTIVE', 'Kentucky'),
    (103, 'USA', 19, 'Kandy', 'ELIMINATED', 'NYC'),
    (104, 'USA', 15, 'Old One', 'WINNER', 'LA');

INSERT INTO "Bracket" ("bracketId", franchise, season, "bracketName", queens) VALUES
    (20, 'USA', 19, 'A', ARRAY['Shea', 'Bob']),
    (21, 'USA', 19, 'B', ARRAY['Naomi', 'Kandy']);

-- League 1 lists its owner first; league 2's users leave the owner out (the migration adds them).
INSERT INTO "League" (id, "leagueName", franchise, season, owner, users, "maxPlayers", "createdAt", "maxQueensPerTeam", "queenSelectionMode") VALUES
    (1, 'Werk Room', 'USA', 19, 'ALICE@X.COM', ARRAY['ALICE@X.COM', 'BEN@X.COM'], 8, '2026-11-01T00:00:00Z', 2, 'OPEN'),
    (2, 'Second', 'USA', 19, 'CARA@X.COM', ARRAY[]::text[], 4, '2026-11-02T00:00:00Z', 1, 'MANUAL');

INSERT INTO "Roster" ("recordId", "leagueName", username, "teamName", franchise, season, queens, "currentPoints", "pointUpdates") VALUES
    (30, 'Werk Room', 'ALICE@X.COM', 'Team A', 'USA', 19, ARRAY['Bob', 'Shea'], 120, ARRAY[60, 60]),
    (31, 'Werk Room', 'BEN@X.COM', 'Team B', 'USA', 19, ARRAY['Naomi'], 15, ARRAY[15]),
    (32, 'Second', 'CARA@X.COM', 'Team C', 'USA', 19, ARRAY[]::text[], 0, ARRAY[]::int[]);

INSERT INTO "LeagueJoinRequest" (id, "leagueName", franchise, season, requester, "teamName", queens, status, "createdAt", "updatedAt") VALUES
    (40, 'Werk Room', 'USA', 19, 'CARA@X.COM', 'Team C2', ARRAY['Kandy', 'Naomi'], 'PENDING', '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z');

INSERT INTO "Notification" ("notifId", source, destination, resolved, content, type, "joinRequestId", "createdAt", "updatedAt") VALUES
    (50, 'SERVER', 'ALICE@X.COM', false, 'Cara wants in', 'JOIN_REQUEST_RECEIVED', 40, '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z'),
    (51, 'SERVER', 'BEN@X.COM', false, 'Old request', 'JOIN_REQUEST_RECEIVED', 999, '2026-11-03T00:00:00Z', '2026-11-03T00:00:00Z');

INSERT INTO "LeagueInvite" (id, "leagueId", code) VALUES (60, 1, 'invite-code');

-- Adjustment 70 is on a live league; 71 is on a league archived with USA 15 (originalLeagueId 900).
INSERT INTO "PointAdjustment" (id, "leagueId", reason, queens, points, "createdAt") VALUES
    (70, 1, 'Cried', ARRAY['Shea', 'Bob'], 10, '2026-11-04T00:00:00Z'),
    (71, 900, 'Old times', ARRAY['Old One'], 5, '2024-05-01T00:00:00Z');
INSERT INTO "PointAdjustmentScore" (id, "adjustmentId", "rosterRecordId", applied) VALUES
    (72, 70, 30, 20),
    (73, 71, 9000, 5);

INSERT INTO "FanSurvey" (id, franchise, season, episode, "startDate", "endDate", computed, "runwayTheme") VALUES
    (80, 'USA', 19, 1, '2026-11-05T00:00:00Z', '2026-11-12T00:00:00Z', true, 'Pink');
INSERT INTO "FanSurveyData" (id, "surveyId", "submittedBy", franchise, season, episode, "completedAt",
    "queenOfTheWeek", "bottomOfTheWeek", "lipSyncWinner", "bestDressed", "worstDressed", "iconicMoment", "cringeMoment") VALUES
    (81, 80, 'ALICE@X.COM', 'USA', 19, 1, '2026-11-06T00:00:00Z', 'Shea', 'Kandy', 'Bob', 'Shea', 'Naomi', 'Bob', 'Kandy'),
    (82, 80, 'BEN@X.COM', 'USA', 19, 1, '2026-11-06T00:00:00Z', 'Bob', 'Kandy', 'Bob', 'Naomi', 'Kandy', NULL, NULL);

INSERT INTO "SeasonFinaleResponse" (id, franchise, season, "submittedBy", winner, "runnerUp", "missCongeniality",
    "bestDressed", "fanFavorite", "tradeOfTheSeason", "mostImproved", "createdAt") VALUES
    (90, 'USA', 19, 'ALICE@X.COM', 'Shea', 'Bob', 'Naomi', 'Shea', 'Bob', 'Kandy', 'Naomi', '2026-11-07T00:00:00Z');

INSERT INTO "EpisodeResult" (id, franchise, season, episode, "maxiWinner", "topQueens", eliminated, "lipSyncWinner",
    "isSnatchGame", "miniWinner", "safeQueens", "bottomQueens", "bracketName", "createdAt") VALUES
    (110, 'USA', 19, 1, ARRAY['Shea'], ARRAY['Shea', 'Bob'], ARRAY['Kandy'], ARRAY['Naomi'],
     false, ARRAY['Bob'], ARRAY[]::text[], ARRAY['Naomi', 'Kandy'], 'A', '2026-11-05T00:00:00Z');
INSERT INTO "EpisodeRosterScore" (id, franchise, season, episode, "rosterRecordId", queens, earned, applied, "pointIndex") VALUES
    (111, 'USA', 19, 1, 30, ARRAY['Bob', 'Shea'], 60, 60, 0);
INSERT INTO "WeeklySurveyResult" (id, franchise, season, episode) VALUES (112, 'USA', 19, 1);

INSERT INTO "LeagueHistory" (id, "originalLeagueId", "leagueName", franchise, season, owner, users, "maxPlayers", "maxQueensPerTeam", "createdAt") VALUES
    (120, 900, 'Old League', 'USA', 15, 'ALICE@X.COM', ARRAY['ALICE@X.COM', 'GONE@X.COM'], 6, 3, '2023-01-01T00:00:00Z');
INSERT INTO "RosterHistory" ("recordId", "originalRecordId", "leagueName", username, "teamName", franchise, season, queens, "currentPoints", "pointUpdates") VALUES
    (121, 9000, 'Old League', 'GONE@X.COM', 'Ghost Team', 'USA', 15, ARRAY['Old One'], 300, ARRAY[100, 200]);
INSERT INTO "FanSurveyHistory" (id, "originalSurveyId", franchise, season, episode, "startDate", "endDate", computed) VALUES
    (122, 7, 'USA', 15, 1, '2023-02-01T00:00:00Z', '2023-02-08T00:00:00Z', true);
INSERT INTO "FanSurveyDataHistory" (id, "originalId", "originalSurveyId", "submittedBy", franchise, season, episode, "completedAt",
    "queenOfTheWeek", "bottomOfTheWeek", "lipSyncWinner", "bestDressed", "worstDressed") VALUES
    (123, 8, 7, 'GONE@X.COM', 'USA', 15, 1, '2023-02-02T00:00:00Z', 'Old One', 'Old One', 'Old One', 'Old One', 'Old One');

INSERT INTO "WorkflowExecutionResults" (id, name, "startedAt", "finishedAt", result) VALUES
    (130, 'DatabaseBackup', '2026-11-01T00:00:00Z', '2026-11-01T00:01:00Z', 'ok');
INSERT INTO "WorkflowExecution" (id, "workflowName", steps, "overallStatus") VALUES ('wf-1', 'DatabaseBackup', '[]', 'SUCCESS');
INSERT INTO "JobLease" (name, holder, "lockedUntil") VALUES ('surveyScheduler', 'host-1', '2026-11-01T00:00:00Z');
