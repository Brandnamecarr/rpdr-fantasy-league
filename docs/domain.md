# Domain Glossary & Scoring Rules

> The business concepts behind the code. Source of truth: `prisma/schema.prisma` and `src/enums/enums.ts` (point values), plus `src/services/leagueOps.service.ts` (how points are applied).

## Concepts

| Term | Meaning | Where it lives |
|---|---|---|
| **Franchise** | A Drag Race show, as a free-text string, e.g. `"USA"` or `"Allstars"`. It's not an enum, so values must match exactly. | `franchise` column on most tables |
| **Season** | A season number within a franchise. `(franchise, season)` identifies a season everywhere. | `ActiveSeasons` |
| **Season status** | `UPCOMING`: announced, the cast may be known, and leagues can form. `ACTIVE`: airing, so scoring and surveys run. `INACTIVE`: over and archived. | `ActiveSeasons.activityStatus` |
| **Queen** | A contestant in one franchise+season. Status: `ACTIVE`, `ELIMINATED`, `WINNER`, `RUNNER_UP`, `MS_CONGENIALITY`, `UNKNOWN_OR_ERROR`. | `Queen` |
| **League** | A group of users playing one franchise+season. It has an owner, a member list, a `maxPlayers` cap, `maxQueensPerTeam` (default 3: the exact number of queens each team picks, per bracket in a bracket season), and a queen selection mode (`OPEN` or `MANUAL`, locked at creation). | `League` |
| **Roster** / **team** | One user's team in one league: a `teamName`, the queens they picked, `currentPoints`, and `pointUpdates` (an array holding the points earned at each scoring event). | `Roster` |
| **Bracket** | Some seasons (e.g. All Stars 11) split the cast into groups `A`/`B`/`C` that compete in different episodes. When a season uses brackets, scoring and look-scraping are filtered to one bracket. | `Bracket`, `ActiveSeasons.isUsingBrackets` |
| **Episode result** | The official outcome of an episode, entered by an admin: maxi winner(s), top queens, eliminated queens, lip-sync winner, and whether it was Snatch Game. | `EpisodeResult` |
| **Fan survey** | A weekly vote that's open between `startDate` and `endDate`. Users in that season vote for Queen of the Week, Bottom of the Week, Lip Sync Winner, Best Dressed (Toot), Worst Dressed (Boot), Iconic Moment and Cringe Moment. | `FanSurvey`, `FanSurveyData` |
| **Look** | A queen's runway photo for an episode. The fan survey's "dressed" categories show these. | S3 `images/<franchise>/<season>/weekly-survey/<episode>/<Queen Name>.<ext>`, uploaded by LookFinder and listed by `GET /leagueOps/getSurveyLooks` |
| **Season finale poll** | A one-time vote per user per season on the season awards (winner, runner-up, Miss Congeniality, and so on). It opens for 7 days (`SEASON_FINALE_SURVEY_WINDOW_DAYS`). | `SeasonFinaleResponse` |
| **Join request** | A request to join a league that the owner approves or denies, as an alternative to joining instantly. | `LeagueJoinRequest` |
| **Invite link** | A league's shareable link. Whoever opens it signs in, picks a team and joins without approval. The owner can reset it, which kills the old link (#172). | `LeagueInvite` |
| **Point adjustment** | Points the league owner adds or removes for queens by hand, with a reason (#173). | `PointAdjustment` |
| **Membership** | A paid tier, **shelved** (#159). Stripe isn't integrated, the `/subscription` routes aren't mounted, and the 1-league free-tier cap is lifted, so any user may own or join any number of leagues. | `Membership`, `subscription.service.ts` (unreferenced) |
| **Workflow** | An admin-run job with an ordered list of steps (backup, scrape looks, send email…). | `src/workflows/` |

## Queen selection

- **OPEN** (default): members pick their own queens when they register, and the bracket rules apply.
- **MANUAL**: members register with no queens. The owner assigns every member's queens, including their own, with `PUT /leagueOps/assignQueens`.
  - A queen can be on only one team in a Manual league.
  - The owner can edit an assignment at any time. Points a team already earned are kept.
  - `maxQueensPerTeam` and the bracket rules don't apply to assignments.
  - A roster with no queens scores 0 each week.

## Scoring

Points belong to **queens**, and a roster earns the sum of its queens' points. A roster's total is **floored at 0** after each weekly update.

### Weekly episode update (`weeklyUpdate`, triggered by an admin)

Placement scores **overwrite** each other in this priority order (the last one wins):
bottom (-5) → eliminated (-15) → safe (+15) → top (+20) → maxi win (+25, or +30 for a **Snatch Game** win).

These **stack** on top of the placement score: mini-challenge win (+20) and lip-sync win (+20).

There is no bottom-two penalty: a bottom queen gets -5, and an eliminated one -15 in place of it, not on top. `GOOD_RUNWAY`, `BAD_RUNWAY`, `ICONIC_MOMENT` and `CRINGE_MOMENT` in `PointManipulation` are used only by the legacy `weeklySurvey` (below). Toots and boots are the fan survey's Best and Worst Dressed, and Iconic and Cringe Moment are fan survey categories (#48).

Side effects:
- The `EpisodeResult` is upserted.
- Eliminated queens get `status = ELIMINATED`.
- If a bracket is given, only that bracket's queens score.

### Fan survey (`computeFanSurvey`)

This runs automatically, as a job (#111). Opening a survey creates its `SurveyJob`, due at the survey's `endDate`. `surveyScheduler` checks every 10 minutes, and once on startup, for due `WAITING` jobs, claims each one (`WAITING` → `RUNNING`) and records how it ended: `DONE`, `NO_RESPONSES`, or `FAILED` (no rosters, unknown bracket, or an error that failed 3 attempts; errors are retried after 10, then 20 minutes). A job left `RUNNING` for 15 minutes counts as a failed attempt. Admins see the jobs in the Workflows tab, and can Rerun a `FAILED` job, Cancel a `WAITING` one, or Close now (the survey stops taking votes and is scored on the next tick). In each category the plurality winner scores, and **ties all score**:
Queen of the Week +10, Bottom of the Week -5, Lip Sync Winner +20, Best Dressed (Toot) +20, Worst Dressed (Boot) -5, Iconic Moment +15, Cringe Moment -5. Iconic and Cringe Moment were added in #48: responses from before then have them null, and an empty vote doesn't count.

The `FanSurvey.computed` flag makes sure a survey is computed only once, whatever calls it. A survey with no responses ends as `NO_RESPONSES` and isn't checked again unless it's reopened.

### Manual adjustments (league owner, #173)

The owner picks queens, a reason and a number of points, positive or negative. Every roster **in that league** gets the points once per picked queen it has at that moment; later roster changes don't move them. The total is floored at 0, and undo reverses what was really applied. Only `currentPoints` changes: `pointUpdates` keeps weekly entries only.

### End of season

- `endOfSeasonUpdate` (admin): winner +50, runner-up +30, third place +15, fourth place +5 (#48; `thirdPlace` and `fourthPlace` are optional). Third and fourth get their award in place of the elimination penalty and become `ELIMINATED`. Every other queen still `ACTIVE` takes the elimination penalty (-15) and becomes `ELIMINATED`. It also sets `ActiveSeasons.endedAt`. It **doesn't** close the season; that's the second step, `POST /admin/closeSeason` (#122).
- `computeSeasonFinale` (admin, or as part of `closeSeason`): tallies the finale poll and awards `LeaguePointAwards`, at most once per season (`ActiveSeasons.finaleScoredAt`). Values: winner 50, runner-up 30, best dressed 30, Miss Congeniality 20, trade of the season 15, most improved 10, fan favorite 10.
- `closeSeason` (admin): scores the finale poll if needed, archives the season and sets it `INACTIVE`, in one transaction. Refused until `endOfSeasonUpdate` has run. See [data-model.md](data-model.md#season-archiving).
- `rescoreEpisode` (admin): replaces a wrongly scored episode's results and points (#148). See [contracts.md](contracts.md).

### Legacy

`weeklySurvey` (`POST /leagueOps/weeklySurvey`, using `WeeklyBonusPoints`) is an older bonus mechanism. The web app no longer calls it, and the fan survey replaced it.
