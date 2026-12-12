-- #116: a league name is unique per franchise and season, not across the whole table.
-- DropIndex
DROP INDEX "League_leagueName_key";

-- CreateIndex
CREATE UNIQUE INDEX "League_franchise_season_leagueName_key" ON "League"("franchise", "season", "leagueName");

-- #118: one roster per user per league. This fails, and the whole migration rolls back, if any
-- duplicate (franchise, season, leagueName, username) rows exist. Find them with:
--   SELECT "franchise","season","leagueName","username",COUNT(*) FROM "Roster" GROUP BY 1,2,3,4 HAVING COUNT(*) > 1;
-- CreateIndex
CREATE UNIQUE INDEX "Roster_franchise_season_leagueName_username_key" ON "Roster"("franchise", "season", "leagueName", "username");
