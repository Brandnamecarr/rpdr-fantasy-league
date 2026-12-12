# Gotchas

> Sharp edges you can't see from any one file. Each is current as of `main` @ `6237704`. When you fix one, delete its entry.

## Identity & auth

- **Emails are stored trimmed and UPPERCASE in every column.** `protect` normalizes `req.user.email`, and every service that writes or looks up an email runs it through `normalizeEmail()` (`src/util/email/normalizeEmail.ts`). New code that touches an email column must do the same. `Notification.source` is the exception: sender labels such as `SERVER` keep their case and only emails are normalized. Restoring an old database dump doesn't normalize, so rerun the `normalize_emails_uppercase` migration's SQL after one.
- There are **four admin mechanisms**: the admin key, the `ADMIN_EMAIL` allowlist, the `User.isAdmin` flag, and the web's `VITE_ADMIN_EMAIL`. See [architecture.md](architecture.md#auth-four-separate-mechanisms). For a new admin-only JWT route, mount `requireAdmin` after `protect` (it accepts either the allowlist or the flag); otherwise pick the one that matches the neighboring code, and say which one in your PR.
- JWTs expire after 1 hour and there's no refresh token. Without `JWT_SECRET`, development signs with `'testing'`; production refuses to start.

## Data

- **A league is identified by `(franchise, season, leagueName)`**, not by name alone (#116): the same name can exist in another season. Every lookup of a league, its rosters or its join requests must filter by all three (or by `League.id`). Routes that find a league by name use `readLeagueKey()` (`src/util/league/leagueKey.ts`) and return 400 without all three.
- There are no foreign keys between leagues, rosters, queens and users; they're joined by strings. Renaming a queen or user doesn't cascade. See [data-model.md](data-model.md).
- **Archiving a season (setting it `INACTIVE`) can't be undone** and deletes that season's fan surveys for good.
- The Prisma enum `ActivityStatus` includes `UPCOMING`; the web's copy doesn't.

## Scoring

- `weeklyUpdate` placement points overwrite each other rather than adding up (see [domain.md](domain.md#scoring)). Rerunning it for the same episode is **refused with 409** and writes nothing (#108): an episode that already has an `EpisodeResult` counts as scored. To rescore an episode you have to remove its `EpisodeResult` row and undo the points by hand; there is no correction route yet.
- `weeklySurvey` is refused with 409 for an episode that already has a `WeeklySurveyResult` row (#147).
- `endOfSeasonUpdate` doesn't set the season `INACTIVE`; that's a separate admin step.

## Runtime

- Only run **one server instance**. The survey scheduler and the in-memory workflow status map are per process.
- The admin Logs tab reads the container's own `logs/app.log`. Logs from before a redeploy or from other tasks aren't there; use CloudWatch for those.
- `/subscription/webhook` needs an `express.raw()` parser mounted **before** `express.json()` in `app.ts`. While subscriptions are shelved (#159), the parser and the `/subscription` mount are both commented out. Restore them together.
- Stripe isn't integrated. `subscription.service.ts` mentions `.claude/plans/subscription-payment-design.md`, but **that file no longer exists**.
- Subscriptions are shelved (#159), so there is **no league cap**: a user may own or join any number of leagues. The 1-league free-tier check (`isOverFreeLeagueLimit`) is commented out at every call site. Search `SUBSCRIPTION-SHELVED` to find everything to restore.
- `build_and_run.sh` runs `node dist/app.js`, which only builds the app and never calls `listen`. Use `npm start` (`dist/server.js`).
