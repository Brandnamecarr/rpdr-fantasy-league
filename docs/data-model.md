# Data Model

> What the tables hold and how they connect. Source of truth: `prisma/schema.prisma`. This explains the parts the schema can't show by itself.

## The big idea: string keys, almost no foreign keys

Only three real Prisma relations exist: `User → Membership`, `FanSurvey → FanSurveyData` and `PointAdjustment → PointAdjustmentScore`. Everything else is joined **in app code** by matching strings:

| Joins on | Tables |
|---|---|
| `(franchise, season)` | nearly everything: `ActiveSeasons`, `Queen`, `League`, `Roster`, `Bracket`, `FanSurvey`, `EpisodeResult`, `SeasonFinaleResponse` |
| `(franchise, season, leagueName)` | `League` ↔ `Roster` ↔ `LeagueJoinRequest` (and `LeagueHistory` ↔ `RosterHistory`) |
| user **email** (trimmed and uppercased by `normalizeEmail()`) | `League.owner`, `League.users[]`, `Roster.username`, `Notification.source/destination`, `*.submittedBy`, `LeagueJoinRequest.requester` |
| queen **name** | `Roster.queens[]`, `Bracket.queens[]`, `EpisodeResult.*[]`, survey vote fields |

Consequences:
- Renaming a queen or changing a user's email **won't** cascade. Every array and string reference keeps the old value.
- League membership is `League.users: String[]` rather than a join table. To count a user's leagues, query `OR: [{ owner: email }, { users: { has: email } }]` (see `isOverFreeLeagueLimit` in `subscription.service.ts`, unused while subscriptions are shelved).
- `League` is unique on `(franchise, season, leagueName)` (#116). The same name can be used in another franchise or season, so a name alone doesn't identify a league. Archiving a season moves its leagues to `LeagueHistory`; that never mattered for names before #116 either, since the live row is deleted.
- `Roster` is unique on `(franchise, season, leagueName, username)`: one team per user per league (#118). Roster inserts map the violation (Prisma `P2002`) to 409.

## Tables by area

- **Users:** `User`, which has email unique and uppercased, a bcrypt `password`, an optional `displayName`, and `isAdmin`. `Membership` is one-to-one with `User` and holds the Stripe fields, all unused. Subscriptions are shelved (#159); the table and its migrations stay.
- **Seasons:** `ActiveSeasons` has one row per `(franchise, season)` and carries the status, premiere date, and bracket configuration. `Bracket` has one row per `(franchise, season, bracketName)`, and its `queens[]` holds queen names.
- **Play:** `League`, `Roster`, `LeagueJoinRequest`. `League.maxQueensPerTeam` is the exact pick per team, or per bracket in a bracket season (#56). Bracket leagues created before #56 stored a total (brackets²) and were not migrated. `League.queenSelectionMode` defaults to `OPEN`. Only `createLeague` sets it, and no route changes it afterwards. In a `MANUAL` league every roster (and join request) starts with `queens: []` until the owner assigns queens with `PUT /leagueOps/assignQueens`. `LeagueHistory` does not keep the mode.
- **Results:** `EpisodeResult` has one row per episode. `FanSurvey` is a survey window for one episode, and holds that episode's `runwayTheme` (saved by LookFinder, null if unknown). The web shows the theme in the survey popup. `FanSurveyData` holds one vote per user per survey. `SeasonFinaleResponse` holds one vote per user per season. `WeeklySurveyResult` has one row per episode whose legacy `weeklySurvey` bonus was applied; its unique key refuses a second run (#147). Likewise an `EpisodeResult` row means the episode is scored, and `weeklyUpdate` refuses to score it again (#108). `EpisodeResult` stores every `weeklyUpdate` input (including `miniWinner`, `safeQueens`, `bottomQueens`, `bracketName`), and `EpisodeRosterScore` is a ledger with one row per roster per scored episode: the queens scored, points earned, points applied after the 0 floor, and the `pointUpdates` index. `POST /admin/rescoreEpisode` uses both (#148). Episodes scored before #148 have no ledger rows and can't be rescored. `ActiveSeasons.endedAt` is set by `endOfSeasonUpdate` and `finaleScoredAt` when the finale poll is scored (#122).
- **Owner tools:** `LeagueInvite` has one row per league with its invite code (#172). `PointAdjustment` is one manual adjustment (reason, queens, points per queen, `undoneAt`), and `PointAdjustmentScore` holds the points it really applied to each roster after the 0 floor, which is what undo reverses (#173). All are keyed by `League.id` (`leagueId`), not by the name key. `PointAdjustmentScore.rosterRecordId` is `Roster.recordId`, kept as `RosterHistory.originalRecordId`.
- **History:** `LeagueHistory`, `RosterHistory`, `FanSurveyHistory` and `FanSurveyDataHistory` are copies of the live rows. They keep `originalLeagueId`/`originalRecordId`/`originalSurveyId`/`originalId` and add `archivedAt`.
- **Ops:** `Notification`, `WorkflowExecution` (live status of each workflow run, kept 7 days, #123), `WorkflowExecutionResults` (completed workflow runs) and `JobLease` (which server instance runs the scheduler, #123).

## Season archiving

Only `POST /admin/closeSeason` archives a season (#122). In one transaction with the finale scoring and the `INACTIVE` status change, it calls `league.service.archiveLeagueSeason()`, which:
1. Copies every `League`, `Roster`, `FanSurvey` and `FanSurveyData` row for that franchise+season into `LeagueHistory`, `RosterHistory`, `FanSurveyHistory` and `FanSurveyDataHistory` (#120).
2. Deletes those rows from the live tables, along with the season's `EpisodeRosterScore` ledger rows and its leagues' `LeagueInvite` rows. `PointAdjustment` rows stay where they are and are found through `LeagueHistory.originalLeagueId` (#173).

Archiving can't be undone, but no data is lost: `GET /leagueOps/getTalliedFanSurveyResults` reads the survey history tables for an archived season. Code that reads past seasons uses the history tables: `getAllRostersByLeague` falls back to `RosterHistory` when a league has no live rosters, and `inactiveUserLeagues` reads `LeagueHistory`.

## Enums

Prisma enums: `QueenStatus`, `ActivityStatus` (`UPCOMING`/`ACTIVE`/`INACTIVE`), `BracketName` (`A`/`B`/`C`), `NotificationType`, `JoinRequestStatus`, `QueenSelectionMode` (`OPEN`/`MANUAL`). The web repo copies some of them by hand in `src/components/utilities/types.ts`. See [contracts.md](contracts.md).

Point values are TypeScript enums in `src/enums/enums.ts` and aren't stored in the database. See [domain.md](domain.md#scoring).
