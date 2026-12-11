# Gotchas

> Sharp edges you can't see from any one file. Each is current as of `main` @ `6237704`. When you fix one, delete its entry.

## Identity & auth

- **Emails are stored trimmed and UPPERCASE in every column.** `protect` normalizes `req.user.email`, and every service that writes or looks up an email runs it through `normalizeEmail()` (`src/util/email/normalizeEmail.ts`). New code that touches an email column must do the same. `Notification.source` is the exception: sender labels such as `SERVER` keep their case and only emails are normalized. Restoring an old database dump doesn't normalize, so rerun the `normalize_emails_uppercase` migration's SQL after one.
- **Many routes trust an email from the body or query instead of `req.user`.** `GET /league/allUserLeagues?email=…`, `POST /leagueOps/addUserToLeague {email}` and others act on whatever email they're given, so any logged-in user can act as someone else. Newer handlers (join requests, notifications, `updateSeason`) correctly use `req.user.email`. **New code must take identity from `req.user`.**
- There are **four admin mechanisms**: the admin key, the `ADMIN_EMAIL` allowlist, the `User.isAdmin` flag, and the web's `VITE_ADMIN_EMAIL`. See [architecture.md](architecture.md#auth-four-separate-mechanisms). For a new admin-only JWT route, mount `requireAdmin` after `protect` (it accepts either the allowlist or the flag); otherwise pick the one that matches the neighboring code, and say which one in your PR.
- JWTs expire after 1 hour and there's no refresh token. Without `JWT_SECRET`, development signs with `'testing'`; production refuses to start.

## Data

- **`League.leagueName` is globally unique**, not per season, so two seasons can't both have a league called "Werk Room".
- There are no foreign keys between leagues, rosters, queens and users; they're joined by strings. Renaming a queen or user doesn't cascade. See [data-model.md](data-model.md).
- `Roster` has no unique `(leagueName, username)` constraint, so code has to check membership before inserting. `addUserToLeague` and the join-request approval do this check inside a transaction.
- **Archiving a season (setting it `INACTIVE`) can't be undone** and deletes that season's fan surveys for good.
- The Prisma enum `ActivityStatus` includes `UPCOMING`; the web's copy doesn't.

## Scoring

- `weeklyUpdate` placement points overwrite each other rather than adding up (see [domain.md](domain.md#scoring)). Rerunning it for the same episode **adds the points again**. The `EpisodeResult` upsert doesn't prevent that.
- `computeFanSurvey` can return the string `'ALREADY_COMPUTED'`, `null`, or a `Roster[]`. Callers must handle all three.
- `endOfSeasonUpdate` doesn't set the season `INACTIVE`; that's a separate admin step.

## Runtime

- Only run **one server instance**. The survey scheduler and the in-memory workflow status map are per process.
- The admin Logs tab reads the container's own `logs/app.log`. Logs from before a redeploy or from other tasks aren't there; use CloudWatch for those.
- `/subscription/webhook` needs an `express.raw()` parser mounted **before** `express.json()` in `app.ts`. While subscriptions are shelved (#159), the parser and the `/subscription` mount are both commented out. Restore them together.
- Stripe isn't integrated. `subscription.service.ts` mentions `.claude/plans/subscription-payment-design.md`, but **that file no longer exists**.
- Subscriptions are shelved (#159), so there is **no league cap**: a user may own or join any number of leagues. The 1-league free-tier check (`isOverFreeLeagueLimit`) is commented out at every call site. Search `SUBSCRIPTION-SHELVED` to find everything to restore.
- `build_and_run.sh` runs `node dist/app.js`, which only builds the app and never calls `listen`. Use `npm start` (`dist/server.js`).
