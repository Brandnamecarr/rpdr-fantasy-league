# Gotchas

> Sharp edges you can't see from any one file. Each is current as of `main` @ `6237704`. When you fix one, delete its entry.

## Identity & auth

- **Emails are stored trimmed and UPPERCASE in every column.** `protect` normalizes `req.user.email`, and every service that writes or looks up an email runs it through `normalizeEmail()` (`src/util/email/normalizeEmail.ts`). New code that touches an email column must do the same. `Notification.source` is the exception: sender labels such as `SERVER` keep their case and only emails are normalized.
- **Admin is one role (#112):** an `ADMIN_EMAIL` owner or a `User.isAdmin` granted admin, checked only through `isAdminUser` / `isAdminRecord` in `TokenManager.ts`. For a new admin-only JWT route, mount `requireAdmin` after `protect`. Don't compare against `ADMIN_EMAIL` or `User.isAdmin` directly: only the owner-only grant/revoke path (`requireOwnerOrAdminKey`) uses `isAdminEmail` on its own. See [architecture.md](architecture.md#the-admin-role-112). The web's `VITE_ADMIN_EMAIL` still decides its admin UI until the web follow-up switches it to the `isAdmin` login field.
- JWTs expire after 1 hour and there's no refresh token. Without `JWT_SECRET`, development signs with `'testing'`; production refuses to start.

## Data

- **A league name is unique only within a season** (#116). Routes that find a league by name use `readLeagueKey()` (`src/util/league/leagueKey.ts`), return 400 without `leagueName`, `franchise` and `season`, and look it up with `leagueWhere()` (`src/util/relations/resolve.ts`). Everything else uses `League.id`.
- **Read rows through `src/util/relations/views.ts`** (#117). Tables hold IDs; the views rebuild the emails, queen names and `franchise`/`season` that responses carry. The history tables still hold strings. See [data-model.md](data-model.md).
- **Database dumps from before #117 can't be restored**: their tables have the old columns. A restore is all or nothing: it runs in one transaction, and any bad row rolls the whole restore back.
- **Archiving a season can't be undone.** Only `POST /admin/closeSeason` does it (#122). Fan surveys are kept in the history tables (#120), but the season's episodes can no longer be rescored.
- The Prisma enum `ActivityStatus` includes `UPCOMING`; the web's copy doesn't.

## Scoring

- `weeklyUpdate` placement points overwrite each other rather than adding up (see [domain.md](domain.md#scoring)). Rerunning it for the same episode is **refused with 409** and writes nothing (#108): an episode that already has an `EpisodeResult` counts as scored. To fix a wrongly scored episode use `POST /admin/rescoreEpisode` (#148). Episodes scored before #148 have no `EpisodeRosterScore` rows, so rescoring them returns 409. Rescoring replaces the episode's points exactly, but where a roster's total hit the 0 floor in a later episode, the result can differ from a first-time scoring.
- `weeklySurvey` is refused with 409 for an episode that already has a `WeeklySurveyResult` row (#147).
- Ending a season is two admin steps (#122): `endOfSeasonUpdate` after the finale airs, then **Close season** (`POST /admin/closeSeason`) once the finale poll closes. Close season refuses to run before step 1, and scores the finale poll before it archives. `endOfSeasonUpdate` itself isn't guarded against a rerun.

- **Never push anything but episode points into `Roster.pointUpdates`.** Fan survey points merge into its last entry, and rescoring edits entries by index. Point adjustments live in their own tables for this reason (#173).
- Scoring reads rosters and then writes totals without locking them, so a point adjustment made in the same instant as a scoring run can be overwritten.

## Runtime

- A workflow run lives in the process that started it. If that process stops mid-run (a redeploy), its `WorkflowExecution` row stays `running` until it is pruned after 7 days.
- The admin Logs tab reads the container's own `logs/app.log`. Logs from before a redeploy or from other tasks aren't there; use CloudWatch for those.
- `/subscription/webhook` needs an `express.raw()` parser mounted **before** `express.json()` in `app.ts`. While subscriptions are shelved (#159), the parser and the `/subscription` mount are both commented out. Restore them together.
- Stripe isn't integrated. `subscription.service.ts` mentions `.claude/plans/subscription-payment-design.md`, but **that file no longer exists**.
- Subscriptions are shelved (#159), so there is **no league cap**: a user may own or join any number of leagues. The 1-league free-tier check (`isOverFreeLeagueLimit`) is commented out at every call site. Search `SUBSCRIPTION-SHELVED` to find everything to restore.
