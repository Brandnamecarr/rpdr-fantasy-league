# Data Model

> What the tables hold and how they connect. Source of truth: `prisma/schema.prisma`. This explains the parts the schema can't show by itself.

## Relations: IDs and foreign keys (#117)

Every live table joins by ID with a real foreign key. Before #117, most tables were joined in app code by franchise and season strings, user emails and queen names. The API is unchanged: responses still carry emails, queen names, `franchise`/`season` and `leagueName`, rebuilt from the relations.

| Link | How |
|---|---|
| A season | `seasonId` → `ActiveSeasons.id` on `Queen`, `League`, `Bracket`, `FanSurvey`, `EpisodeResult`, `WeeklySurveyResult`, `SeasonFinaleResponse` and the history tables. `ActiveSeasons` is unique on `(franchise, season)`. |
| A user | `League.ownerId`, `LeagueMember.userId`, `Roster.userId`, `LeagueJoinRequest.requesterId`, `Notification.recipientId`, `FanSurveyData.submittedById`, `SeasonFinaleResponse.submittedById` → `User.id` |
| League membership | the `LeagueMember` table `(leagueId, userId, joinedAt)`; `League.users` in responses is the members' emails in `joinedAt` order. The owner is always a member. A roster requires its user's `LeagueMember` row. |
| A queen list | rows with a `position`: `RosterQueen`, `JoinRequestQueen`, `PointAdjustmentQueen`. Episode results are `EpisodeResultQueen` rows with a `role` (`EpisodeRole`). |
| A bracket | `Queen.bracketId` (a queen is in at most one bracket); `EpisodeResult.bracketId` |
| A vote | `FanSurveyVote` and `SeasonFinaleVote`: one row per `(responseId, category)` with a `queenId`. An unanswered optional category (Iconic, Cringe) has no row. |
| The score ledger | `EpisodeRosterScore.episodeResultId` and `rosterRecordId`; the queens scored are `queenIds: Int[]` |

Code that turns request names into IDs and rows back into the old shapes:
- `src/util/relations/resolve.ts` resolves names to IDs: `seasonIdFor` (throws `SEASON_NOT_FOUND`), `queenIdsFor` (`UNKNOWN_QUEEN`), `userIdFor` (`USER_NOT_FOUND`), `seasonWhere`/`leagueWhere` for filters.
- `src/util/relations/views.ts` holds the Prisma `include`s and mappers (`toLeague`, `toRoster`, `toEpisodeResult`, …) that rebuild each response shape. Read a table through its view; don't hand-build the shape.

Consequences:
- Renaming a queen or changing a user's email now shows everywhere at once. The history tables are the exception: they keep string snapshots (emails, queen names, `franchise`/`season`) plus `seasonId`, because they describe the past.
- An unknown queen name is refused with 400 rather than stored.
- Deleting a league cascades to its members, rosters (and their queens and ledger rows), join requests and invite. A notification's `joinRequestId` becomes null when its request goes.
- `PointAdjustment.leagueId` and `PointAdjustmentScore.rosterRecordId` are plain integers with no foreign key, because they outlive archiving (see below).
- `League` is unique on `(seasonId, leagueName)` (#116) and `Roster` on `(leagueId, userId)` (#118). Roster inserts map the violation (Prisma `P2002`) to 409.
- `Membership` (the shelved Stripe fields) is untouched.

## Tables by area

- **Users:** `User`, which has email unique and uppercased, a bcrypt `password`, an optional `displayName`, and `isAdmin`. `Membership` is one-to-one with `User` and holds the Stripe fields, all unused. Subscriptions are shelved (#159); the table and its migrations stay.
- **Seasons:** `ActiveSeasons` has one row per `(franchise, season)` and carries the status, premiere date, and bracket configuration. `Bracket` has one row per `(seasonId, bracketName)`; its queens are the `Queen` rows whose `bracketId` points at it, listed in `queenId` order.
- **Play:** `League`, `Roster`, `LeagueJoinRequest`. `League.maxQueensPerTeam` is the exact pick per team, or per bracket in a bracket season (#56). Bracket leagues created before #56 stored a total (brackets²) instead. The only such leagues were All Stars 11's, now archived; their `LeagueHistory` rows keep the total, which nothing reads, so they were never migrated (#183). `League.queenSelectionMode` defaults to `OPEN`. Only `createLeague` sets it, and no route changes it afterwards. In a `MANUAL` league every roster (and join request) starts with no queens until the owner assigns queens with `PUT /leagueOps/assignQueens`. `LeagueHistory` does not keep the mode.
- **Results:** `EpisodeResult` has one row per episode. `FanSurvey` is a survey window for one episode, and holds that episode's `runwayTheme` (saved by LookFinder, null if unknown). The web shows the theme in the survey popup. `FanSurveyData` holds one response per user per survey, with its votes in `FanSurveyVote`. `SeasonFinaleResponse` holds one response per user per season, with its votes in `SeasonFinaleVote`. `WeeklySurveyResult` has one row per episode whose legacy `weeklySurvey` bonus was applied; its unique key refuses a second run (#147). Likewise an `EpisodeResult` row means the episode is scored, and `weeklyUpdate` refuses to score it again (#108). `EpisodeResult` stores every `weeklyUpdate` input: each queen is an `EpisodeResultQueen` row with her role, and the bracket is `bracketId`, and `EpisodeRosterScore` is a ledger with one row per roster per scored episode: the queens scored, points earned, points applied after the 0 floor, and the `pointUpdates` index. `POST /admin/rescoreEpisode` uses both (#148). Episodes scored before #148 have no ledger rows and can't be rescored. `ActiveSeasons.endedAt` is set by `endOfSeasonUpdate` and `finaleScoredAt` when the finale poll is scored (#122).
- **Owner tools:** `LeagueInvite` has one row per league with its invite code (#172). `PointAdjustment` is one manual adjustment (reason, queens, points per queen, `undoneAt`), and `PointAdjustmentScore` holds the points it really applied to each roster after the 0 floor, which is what undo reverses (#173). All are keyed by `League.id` (`leagueId`). `PointAdjustment.leagueId` has no foreign key so it can name an archived league. `PointAdjustmentScore.rosterRecordId` is `Roster.recordId`, kept as `RosterHistory.originalRecordId`.
- **History:** `LeagueHistory`, `RosterHistory`, `FanSurveyHistory` and `FanSurveyDataHistory` are copies of the live rows. They keep `originalLeagueId`/`originalRecordId`/`originalSurveyId`/`originalId`, string snapshots of emails and queen names, `seasonId`, and add `archivedAt`.
- **Ops:** `Notification`, `WorkflowExecution` (live status of each workflow run, kept 7 days, #123), `WorkflowExecutionResults` (completed workflow runs) `JobLease` (which server instance runs the scheduler, #123) and `SurveyJob` (#111): one scoring job per `FanSurvey` (unique `surveyId`, cascades with the survey), with `status`, `scheduledFor` (the survey's `endDate`, or a retry time), `startedAt`, `finishedAt`, `attempts`, `result` (JSON) and `error`. Surveys scored before #111 have no job.

## Season archiving

Only `POST /admin/closeSeason` archives a season (#122). In one transaction with the finale scoring and the `INACTIVE` status change, it calls `league.service.archiveLeagueSeason()`, which:
1. Copies every `League`, `Roster`, `FanSurvey` and `FanSurveyData` row of the season, as their API shapes (emails and queen names), into `LeagueHistory`, `RosterHistory`, `FanSurveyHistory` and `FanSurveyDataHistory` (#120).
2. Deletes the season's leagues and fan surveys; the foreign keys cascade to members, rosters, their queens, join requests, invites, ledger rows, survey responses, votes and survey jobs. `PointAdjustment` rows stay where they are and are found through `LeagueHistory.originalLeagueId` (#173).

Archiving can't be undone, but no data is lost: `GET /leagueOps/getTalliedFanSurveyResults` reads the survey history tables for an archived season. Code that reads past seasons uses the history tables: `getAllRostersByLeague` reads `RosterHistory` for a league found in `LeagueHistory`, and `inactiveUserLeagues` reads `LeagueHistory`.

## Enums

Prisma enums: `QueenStatus`, `ActivityStatus` (`UPCOMING`/`ACTIVE`/`INACTIVE`), `BracketName` (`A`/`B`/`C`), `NotificationType`, `JoinRequestStatus`, `QueenSelectionMode` (`OPEN`/`MANUAL`), `SurveyJobStatus` (#111; returned by `GET /admin/surveyJobs`), and since #117 `EpisodeRole`, `FanSurveyCategory` and `SeasonFinaleCategory` (internal only: no response carries them). The web repo copies some of them by hand in `src/components/utilities/types.ts`. See [contracts.md](contracts.md).

Point values are TypeScript enums in `src/enums/enums.ts` and aren't stored in the database. See [domain.md](domain.md#scoring).
