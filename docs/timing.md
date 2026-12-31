# Timing: seasons and surveys

> What sets and closes season dates, the finale poll and weekly fan surveys, and where the gaps are.
> If this doc disagrees with the code, the code wins. Fix the doc in the same PR.

## Season fields

Model `ActiveSeasons` in `prisma/schema.prisma`. Only the timing fields are listed.

| Field | Type | Default | Written by |
|---|---|---|---|
| `activityStatus` | `ActivityStatus` | `UPCOMING` | `updateSeason` (any value but `INACTIVE`), `closeSeason` (`INACTIVE`) |
| `premiereDate` | `String?` | none | `setUpcomingSeason` (no working caller) |
| `startDate` | `DateTime?` | none | `addSeason`, `updateSeason` |
| `endDate` | `DateTime?` | none | `addSeason`, `updateSeason` |
| `endedAt` | `DateTime?` | none | `endOfSeasonUpdate` |
| `finaleScoredAt` | `DateTime?` | none | `scoreSeasonFinale` |

## What sets season times

**Creating and editing a season.** `POST /activeSeasons/addSeason` and `POST /activeSeasons/updateSeason` use `requireAdmin` (`src/routes/activeSeasons.routes.ts`).

- Both take optional `startDate` and `endDate` as `MM-DD-YYYY`. `parseDateField` in `src/controllers/activeSeasons.controller.ts` turns each into server-local midnight.
- The controllers `addSeason` and `updateSeason` in the same file call `addSeason` and `updateSeason` in `src/services/activeSeasons.service.ts`, which write the dates. A date that is left out is not changed.
- The admin Seasons tab (`rpdr-fantasy-web` `src/components/Admin/SeasonsTab.tsx`) converts its `YYYY-MM-DD` inputs to this format.

**Status.** `updateSeason` sets `activityStatus` by hand and refuses `INACTIVE`, in both the controller and the service. Only `closeSeason` sets `INACTIVE`.

**Premiere date.** `setUpcomingSeason` in `src/services/activeSeasons.service.ts` writes `premiereDate`. It is meant for the `fetchUpcomingSeasons` workflow (`src/workflows/fetchUpcomingSeasons.ts`), which is a TODO stub that writes nothing.

**End of season.** These admin routes use `protectAdmin` (`src/routes/admin.routes.ts`, which also guards `workflows/execute` and `surveyJobs/*`). The order is `endOfSeasonUpdate` after the finale airs, then `closeSeason` once the finale poll closes.

| Route | Controller (`src/controllers/admin.controller.ts`) | Service (`src/services/leagueOps.service.ts`) | Time field |
|---|---|---|---|
| `POST /admin/endOfSeasonUpdate` | `endOfSeasonUpdate` | `endOfSeasonUpdate` | sets `endedAt` |
| `POST /admin/closeSeason` | `closeSeason` | `closeSeason` | sets `finaleScoredAt` if the poll is unscored, and `activityStatus` to `INACTIVE` |
| `POST /admin/computeSeasonFinale` | `computeSeasonFinale` | `computeSeasonFinale` | sets `finaleScoredAt` |

Both scoring paths go through `scoreSeasonFinale`, an internal function in `src/services/leagueOps.service.ts`. It leaves `finaleScoredAt` unset when there are no responses or no rosters. `closeSeason` requires `endedAt`.

## What reads season times

- `getSurveyWindow` in `src/services/activeSeasons.service.ts`: the finale poll opens `SEASON_FINALE_SURVEY_WINDOW_DAYS` (7) days before the season's `endDate` and closes at `endDate`.
- `getFinaleEligibleSeasons` in the same file: lists `ACTIVE` seasons whose `endDate` is between now and 7 days from now.
- `submitSeasonFinale` in `src/controllers/leagueOps.controller.ts`: rejects a submission outside the `getSurveyWindow` window with a 403.
- `assertCanJoin` in `src/services/invite.service.ts`: a season with `endedAt` set, or `INACTIVE`, takes no new league members.

No server logic reads season `startDate`. It is stored and returned to clients.

## Weekly fan surveys

A `FanSurvey` has its own `startDate` and `endDate`, one survey per season and episode.

### How a survey opens

| Path | Window |
|---|---|
| `POST /leagueOps/openFanSurvey` (`requireAdmin`), controller `openFanSurvey` in `src/controllers/leagueOps.controller.ts` | `startDate` defaults to now, `endDate` to start + 7 days |
| LookFinder step `LookFinder-L3-OpenSurvey` (`src/workflows/lookFinder.ts`), run by an admin through `POST /admin/workflows/execute` | starts now, lasts `SURVEY_WINDOW_DAYS` (6) days |

Both call `openFanSurvey` in `src/services/leagueOps.service.ts`. It upserts the `FanSurvey`. Unless the survey is already `computed`, it also creates or resets the survey's `SurveyJob` with `scheduledFor = endDate`. A job that is `RUNNING` or `DONE` is not reset.

### How long it stays open

A survey is open while `startDate <= now <= endDate`.

- `getOpenSurveysForUser` in `src/services/leagueOps.service.ts` lists only open surveys.
- `submitFanSurvey` in the same file refuses a vote outside the window with `SURVEY_CLOSED`.

### What closes it

Voting stops when `endDate` passes. Scoring is a separate step:

- `src/util/server/surveyScheduler.ts` ticks every 10 minutes and once at startup. Only the instance holding the job lease runs the tick.
- Each tick calls `runDueSurveyJobs` in `src/services/surveyJob.service.ts`, which runs due `WAITING` jobs through `computeFanSurvey` in `src/services/leagueOps.service.ts`.
- A thrown error is retried until the job has used `MAX_ATTEMPTS` (3) attempts, waiting `RETRY_STEP_MS` (10 minutes) times the attempts used. A job `RUNNING` longer than `STUCK_AFTER_MS` (15 minutes) counts as a failed attempt.

Manual controls:

| Route | Function in `src/services/surveyJob.service.ts` | Effect |
|---|---|---|
| `GET /admin/surveyJobs` | `listSurveyJobs` | lists the latest jobs |
| `POST /admin/surveyJobs/closeNow` | `closeSurveyJobNow` | for a `WAITING` job: moves a later `endDate` to now and makes the job due |
| `POST /admin/surveyJobs/cancel` | `cancelSurveyJob` | marks a `WAITING` job `CANCELLED` |
| `POST /admin/surveyJobs/rerun` | `rerunSurveyJob` | queues a `FAILED` job again, due now |
| `POST /leagueOps/computeFanSurvey` (`requireAdmin`) | `computeSurveyNow` (called by controller `computeFanSurvey` in `src/controllers/leagueOps.controller.ts`) | scores the survey immediately |

## Gaps and risks

- Nothing checks that `startDate` is before `endDate`, for seasons (`addSeason`, `updateSeason` in `src/services/activeSeasons.service.ts`) or surveys (`openFanSurvey` in `src/services/leagueOps.service.ts`).
  An invalid survey date passes unchecked through `openFanSurvey` in `src/controllers/leagueOps.controller.ts` (`new Date(...)`); Prisma rejects the write, the caller gets a 500 `Error opening fan survey`, and nothing is stored.
  A bad season date is not rejected either. `parseDateField` returns undefined when a part is missing, zero or non-numeric, so the date is dropped silently and the request still succeeds.
  It does not check ranges or order of parts, so other bad values are stored as a different date: `02-31-2026` becomes March 3, 2026, `13-45-2026` becomes February 14, 2027, and `2026-12-30` (wrong format) becomes a date in 2098.
- Season dates are server-local midnight (`parseDateField`). The finale poll closes at the start of `endDate` (`getSurveyWindow`), and the times move if the server's time zone changes.
- A season with no `endDate` puts no time limit on finale submissions (`getSurveyWindow` returns null, so `submitSeasonFinale` skips the check), but `getFinaleEligibleSeasons` never lists it.
- Nothing moves a season from `UPCOMING` to `ACTIVE` on its own or reads season `startDate`, and `premiereDate` is never written (`src/workflows/fetchUpcomingSeasons.ts` is a stub).
  The `updateSeason` controller requires `status` even to change only dates, and cannot clear a date.
- `closeSeason` and `computeSeasonFinale` in `src/services/leagueOps.service.ts` do not check that the finale window has closed. Votes cast after scoring are never counted.
- `computeSurveyNow` does not check that the survey has closed. Votes cast after scoring are accepted by `submitFanSurvey` but never counted.
- `cancelSurveyJob` leaves the survey taking votes until `endDate`. The scheduler does not run a `CANCELLED` job, so those votes stay unscored unless an admin calls `computeSurveyNow`, or reopens the survey through `openFanSurvey` (route or LookFinder), which puts the job back to `WAITING` with the new `endDate` while the survey is not `computed`.
- Running `openFanSurvey` or LookFinder again on a scored survey can reopen voting but schedules no job. Running LookFinder again restarts the window from now.
- `openFanSurvey` does not check the season's `activityStatus`.
- Survey length differs: 6 days from LookFinder (`SURVEY_WINDOW_DAYS`), 7 by default from the `openFanSurvey` controller. The `computeFanSurvey` route comment in `src/routes/leagueOps.routes.ts` says "Fri-Thu", which nothing enforces.
- The `addSeason` and `updateSeason` comments in `src/routes/activeSeasons.routes.ts` leave out `startDate`/`endDate`. The code accepts both as `MM-DD-YYYY`, and requires `status` on `updateSeason`.
  This doc leaves those comments alone because its issue (#93) allows no code changes.

This list comes from reading the code. No fixes are decided here.
