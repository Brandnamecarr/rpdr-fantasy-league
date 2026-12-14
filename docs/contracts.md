# API Routes & Cross-Repo Contracts

> Everything `rpdr-fantasy-web` depends on. Nothing generates or checks these by machine: each item below is **kept in sync by hand**. When you change one side, change the other side in a PR to that repo.
> Source of truth: `src/app.ts` (mount prefixes), `src/routes/*.routes.ts` (paths and auth), `src/types/api-types.ts` (body shapes). The frontend mirror is `rpdr-fantasy-web/src/components/utilities/constants.ts` and `types.ts`.

## What must stay in sync

| Contract | Backend | Frontend |
|---|---|---|
| Route URLs | `app.ts` prefix + `routes/*.routes.ts` path | One constant per route in `constants.ts` (e.g. `CREATE_LEAGUE_ROUTE`) |
| Request/response shapes | `types/api-types.ts`, Prisma models | `utilities/types.ts`, rewritten by hand rather than imported |
| Enum values | `prisma/schema.prisma` enums (including `QueenSelectionMode`, which the web mirrors as `'OPEN' \| 'MANUAL'`) | String unions in `types.ts`. |
| Error body | `{ Error: string }` | `getDataFromServer` and `postDataToServer` read `message`, `error` or `Error` through one parser (`readErrorMessage` in `utilities/util.ts`), so the backend's message shows on GET and POST failures alike (rpdr-fantasy-web#23). `adminFetch` reads `Error`. |
| Workflow IDs and step names | `workflows/*.ts` (`id`, `steps[].name`) registered in `workflow.definitions.ts` | Served by `GET /admin/workflows` (#127). `WorkflowsTab.tsx` has no copy, but its input forms are keyed on `id`, so renaming an input workflow's `id` breaks its form |
| Workflow inputs | `LookFinderInput`, `SendEmailInput`, `SendNotificationInput`, `DatabaseRestoreInput` in `types/domain-types.ts` | Input forms in `WorkflowsTab.tsx` |
| Email casing | Stored trimmed and UPPERCASE in every column. The server normalizes every email it's sent, so clients may send any case. `/users/auth` and `/users/create` return the stored email. | After login, `AuthContext` keeps the **server-returned (uppercase)** email and sends it in later requests. See [gotchas.md](gotchas.md). |
| Admin identity | `ADMIN_EMAIL` env var (compared case-insensitively) | `VITE_ADMIN_EMAIL` is compared with `===` against the uppercase email, so **it must be uppercase**. It only decides whether to show admin UI and isn't a security boundary. |

## Routes

Auth key: **P** = public, **J** = JWT (`protect`), **JA** = JWT from an admin account (`protect` + `requireAdmin`), **A** = admin key (`protectAdmin`). Routes marked † are **not called by the web app** today: they're used by scripts or admins, are legacy, or are waiting on features that aren't built.

| Prefix | Auth | Routes |
|---|---|---|
| *(root)* | P | `GET /health`† |
| `/users` | mixed | P: `POST auth`, `POST create` (returns `{ user, token }`; `user` never includes `password`; both set the `rpdr_session` cookie and leave out `token` when `X-RPDR-Client` is sent), `POST logout` · J: `POST updatePassword` (the caller's), `GET getUserRecord` (the caller's; never includes `password`), `PATCH displayName`, `POST getDisplayNames` · JA: `GET getAll`†, `GET getAllEmails`† (the iOS app calls this during sign-up and has to stop) · A: `POST setAdmin`† |
| `/league` | J | `GET getAllLeagues`, `GET allUserLeagues`†, `GET inactiveUserLeagues`, `GET getAvailableLeagues` (paged search, see below), `POST getLeague`, `POST createLeague` |
| `/leagueOps` | J | Rosters: `GET getAllRosters`†, `GET getRostersByFranchiseAndSeason`, `POST getAllLeagueRosters`. Membership: `POST addUserToLeague`, `POST removeUserFromLeague` (owner only; deletes the member's roster), `POST deleteLeague` (owner only, season `UPCOMING` or `ACTIVE`; deletes the league with its rosters and join requests, #163), `PUT assignQueens` (owner only; Manual leagues), `POST increaseLeagueSize` (owner only; despite the name, sets any size from the member count up, #158). Join requests: `POST requestToJoinLeague`†, `approveJoinRequest`†, `denyJoinRequest`†, `getPendingJoinRequests`† (**built on the backend, no UI yet**). Scoring (**JA**): `POST weeklyUpdate`† (the web uses `/admin/weeklyUpdate`), `POST weeklySurvey`† (legacy; requires `episode`). Surveys: `GET getOpenSurveys`, `GET getAllSurveys`, `GET getSurveyLooks`, `POST openFanSurvey`† (**JA**), `POST submitFanSurvey`, `POST computeFanSurvey`† (**JA**), `POST submitSeasonFinale`. History: `GET getEpisodeHistory`, `GET getTalliedFanSurveyResults` |
| `/notifications` | J | `POST get`, `POST getAllActive`, `POST newNotification`, `POST updateNotification` |
| `/queens` | J | `GET getQueensByFranSeas`, `POST addNewQueens` (**JA**) · †: `GET getAll`, `GET getQueenByName`, `GET getQueenStatus`, `POST addNewQueen` (**JA**), `POST updateQueenStatus` (**JA**), `POST getQueenId` |
| `/activeSeason` | J | `GET getActiveSeasons`, `GET getFinaleEligibleSeasons`, `GET getUpcomingSeasons`, `GET getAllSeasons`, `POST addSeason` (**JA**), `POST updateSeason` (setting `INACTIVE` requires `User.isAdmin`), `POST addBracket`† (**JA**), `GET getBrackets` |
| `/admin` | A | Scoring: `POST weeklyUpdate`, `POST endOfSeasonUpdate`, `POST computeSeasonFinale`†. Data: `GET users`, `GET activeSeasons`, `GET queens`, `GET brackets`, `GET tables`, `GET tables/:table`, `GET logs`. Users: `POST resetPassword`, `GET getJwt`†. Session (**P**): `POST session` (`{ key }` → `rpdr_admin_session` cookie), `POST endSession`. Database: `GET dump`†, `POST dump`† (restore), `GET backups`, `POST restoreFromBackup`†, `POST deleteLeague`†. Workflows: `GET workflows`, `POST workflows/execute`, `GET workflows/status/:executionId` |
| `/subscription` | — | **Shelved (#159): not mounted in `app.ts`, so every `/subscription/*` request returns 404.** `subscription.routes.ts` still defines `POST start`, `POST cancel`, `GET status` (J) and `POST webhook` (P), all stubs. The web's `SUBSCRIPTION_*` constants and `SubscriptionStatus` type are commented out too. Search `SUBSCRIPTION-SHELVED` to restore. |

Before #159, `POST /league/createLeague`, `POST /leagueOps/addUserToLeague`, `requestToJoinLeague` and `approveJoinRequest` returned `403 { Error: 'FREE_TIER_LEAGUE_LIMIT' }` once a free user was in one league. They no longer do.

**`GET /league/getAvailableLeagues`** takes optional `q` (league name contains, case-insensitive), `franchise`, `season`, `page` (default 1) and `pageSize` (default 20, at most 50), and returns `{ leagues, total, page, pageSize }` (`AvailableLeaguesPage` in `types/api-types.ts`). It leaves out full leagues and leagues the caller owns or plays in. Each league has `playerCount`, `spotsLeft` and `ownerDisplayName` and **never any email**: no `users`, no `owner`. Before #150 it returned a bare `League[]` with emails; the iOS app (`LeagueService.getAvailableLeagues`) still expects that shape, so its available-leagues screen fails until it's updated. Each league also has `queenSelectionMode` (`OPEN` or `MANUAL`).

**`PUT /leagueOps/assignQueens`** takes `{ leagueName, franchise, season, username, queens }`. The caller comes from the JWT and must be the league owner, and the league must be `MANUAL`. `queens` is the member's full new list of distinct names (`[]` clears it). Returns 200 with the updated `Roster` (only `queens` changes; points are kept); 400 for a bad body, an `OPEN` league or a queen outside the league's franchise and season; 403 when the caller isn't the owner; 404 when the league or the member's roster isn't found; 409 when a queen is already on another roster in the league.

**Identity (#105).** Every J route takes the caller from the JWT (`req.user.email`). `GET allUserLeagues`, `GET inactiveUserLeagues` and `GET getUserRecord` ignore an `email` query param; `POST createLeague` ignores `owner` (the caller is the owner) and `POST addUserToLeague` ignores `username` (the caller joins); `POST updatePassword` ignores `email`. Old clients that still send those fields keep working. `removeUserFromLeague`'s `email` is the member to remove, not the caller, and only the league owner may call it.

**Queen count (#56).** `maxQueensPerTeam` is the **exact** number of queens each team picks in an `OPEN` league: in total in a regular season, or from **each** bracket in a bracket season (and none outside the brackets). In a regular season every name must also be a queen of that franchise and season, or the error is `Unknown queen(s) for <franchise> season <season>: <names>`. `createLeague` (OPEN), `addUserToLeague` and `requestToJoinLeague` return 400 when the pick doesn't match, and `approveJoinRequest` returns 400 when a stored OPEN request doesn't. `createLeague` returns 400 when `maxQueensPerTeam` isn't a whole number of at least 1. `MANUAL` leagues skip the count. The web mirrors these rules in `utilities/queenCount.ts`.

**Queen selection mode.** `POST /league/createLeague` takes an optional `queenSelectionMode`: absent means `OPEN`, and any value other than `OPEN` or `MANUAL` gets 400. A `MANUAL` create must send no `queens` or `[]` (anything else gets 400), and the owner's roster starts with `queens: []`. No route changes the mode after creation. In a `MANUAL` league, `addUserToLeague` and `requestToJoinLeague` return 400 for `queens` other than absent or `[]`, and store the roster or request with `queens: []`; `approveJoinRequest` creates the roster with `queens: []`.

**League key (#116, #118).** A league name is unique only within a franchise and season. Every route that finds a league by name requires `leagueName`, `franchise` and `season`, and returns 400 without them: `POST /league/getLeague`, `POST /leagueOps/addUserToLeague`, `removeUserFromLeague`, `PUT assignQueens`, `POST getAllLeagueRosters`, `requestToJoinLeague`, `increaseLeagueSize` and `POST /admin/deleteLeague`. `POST /league/createLeague` returns 409 when the name is taken in that franchise and season. `addUserToLeague` and `approveJoinRequest` return 409 when the user already has a roster in the league. The iOS app sends only `leagueName` to `getAllLeagueRosters`, so that call gets 400 until the app is updated.

**Scoring reruns (#108, #147).** `POST /leagueOps/weeklyUpdate` and `POST /admin/weeklyUpdate` return 409 `{ Error }` for an episode that already has an `EpisodeResult`. `POST /leagueOps/weeklySurvey` takes a required `episode` (400 without it) and returns 409 `{ Error }` when that franchise/season/episode's survey was already applied. In both cases nothing is written: the check and every point write run in one transaction.

**Owner league delete (#163).** `POST /leagueOps/deleteLeague` takes `{ leagueName, franchise, season }`. The caller comes from the JWT and must be the owner. Returns 200 `{ deletedRosters, deletedJoinRequests }`; 400 without the key; 403 not the owner; 404 unknown league; 409 when the season isn't `UPCOMING` or `ACTIVE`. Nothing is archived and members aren't notified. `JOIN_REQUEST_RECEIVED` notifications for the deleted requests stay, and approving one returns 404.

**League size (#158).** `POST /leagueOps/increaseLeagueSize` sets `maxPlayers` to any whole number from the current member count up, lower or higher than now. Below the member count returns 400 naming the count. The path keeps its old name because the iOS app calls it.

**Workflows (#127).** `GET /admin/workflows` returns `{ id, name, stepNames, requiresInput, inputFields }[]` from the backend registry. The web's Workflows tab builds its list from it.

Each route's request body is documented in a `// Doc:` comment above it in `routes/*.routes.ts`. Read those rather than copying them here.

Route naming is inconsistent (`getQueensByFranSeas`, `allUserLeagues`, `/activeSeason` singular), and many reads use `POST`. Keep existing URLs as they are, because the web depends on them. For new routes, follow [style.md](style.md).
