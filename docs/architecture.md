# Architecture

> How the server is put together. Source of truth: `src/app.ts`, `src/server.ts`, `src/util/credentials/TokenManager.ts`, `Dockerfile`, `task-definition.json`.

## Stack

Node 20, Express 5, TypeScript (strict, CommonJS), Prisma 5 → PostgreSQL. Auth uses `jsonwebtoken` and `bcrypt`. Other libraries: AWS SDK v3 for S3, `nodemailer` for SMTP, and `cheerio` for scraping the fandom wiki.

## Layout

```
src/
  server.ts            # entry: loads dotenv, app.listen, starts surveyScheduler
  app.ts               # middleware + mounts every router
  routes/X.routes.ts   # URL -> controller, plus auth middleware. No logic.
  controllers/X.controller.ts  # reads req, validates, maps errors -> HTTP status, calls service
  services/X.service.ts        # business logic + Prisma queries. No req/res.
  workflows/           # admin-run jobs (see recipes/add-workflow.md)
  db/prisma.client.ts  # the single PrismaClient instance; always import this
  types/api-types.ts   # HTTP request/response shapes
  types/domain-types.ts# internal shapes (token payload, workflows, logs)
  enums/enums.ts       # scoring point values, LogLevel
  util/{aws,credentials,email,logger,server}/  # S3, JWT/bcrypt, SMTP, logger, scheduler
  util/relations/      # #117: names → IDs (resolve.ts) and rows → response shapes (views.ts)
```

## Request flow

`app.ts` → `routes/<x>.routes.ts` → auth middleware → `controllers/<x>.controller.ts` → `services/<x>.service.ts` → `prisma`.

A request passes through these middlewares in order:
1. `trust proxy` (so `req.ip` is the real client IP behind the ALB).
2. CORS, restricted to the `CORS_ORIGIN` origin and to `GET`/`POST`/`PATCH`/`PUT`, with `credentials: true` so the web app can send its session cookies, and the `X-RPDR-Client`/`X-RPDR-As-Admin` headers allowed.
3. `express.json()`.

The `/subscription/webhook` raw parser is commented out while subscriptions are shelved (#159). If it comes back, it must sit before `express.json()` again.

Routes outside any router:
- `GET /health`: the ALB health check.

Services signal business-rule failures by **throwing string error codes** (e.g. `'LEAGUE_FULL'`, `'NOT_OWNER'`), and the controller maps each code to a 4xx response. "Not found" usually comes back as `null`.

## Auth

There are two ways to authenticate (the user JWT and the admin key) and **one admin role**.

| Mechanism | How | Used on |
|---|---|---|
| `protect` | The user JWT, from `Authorization: Bearer <JWT>` (iOS, scripts) or the `rpdr_session` httpOnly cookie (web). The JWT is signed with `JWT_SECRET`, expires after **1h**, and carries `{id, email}`. The decoded payload goes on `req.user` (`AuthRequest`). With `X-RPDR-As-Admin` and a valid admin session cookie, `req.user` is `findAdminAccount()` instead (below). | Most routers, via `router.use(protect)` |
| `protectAdmin` | `Authorization: Bearer <ADMIN_API_KEY>` (a static key that never expires), or the `rpdr_admin_session` httpOnly cookie from `POST /admin/session` (30 minutes). | `/admin/*` |

### The admin role (#112)

A user is an admin if **either** holds:

- **Owner:** their email is in `ADMIN_EMAIL`, one address or a comma-separated list (`boss@x.com` or `boss@x.com, deputy@x.com`), compared case-insensitively. Set in the environment only. Owners can't be revoked through the API, and a compromised admin account can't lock them out. Removing one takes an env change and a redeploy.
- **Granted admin:** their `User.isAdmin` flag is true. Owners (or the admin key) set it at runtime through `POST /users/setAdmin`.

Every admin check goes through `isAdminUser(email)` in `TokenManager.ts` (or `isAdminRecord(user)` when the `User` row is already loaded): `requireAdmin`, the notification handlers, league privacy (`assertCanViewLeague`), and the `isAdmin` field that `POST /users/auth` and `GET /users/getUserRecord` return. It reads the database on every call and the role isn't in the JWT, so a revoked admin gets 403 on their next request. Clients use the returned `isAdmin` only to decide whether to show admin UI; the server enforces every admin route.

- **`requireAdmin`:** mount it after `protect` on any JWT route that changes shared data (scoring, surveys, queens, seasons) or lists users. Admins pass; others get 403.
- **`requireOwnerOrAdminKey`:** only on `POST /users/setAdmin`. Passes the admin key, the admin session cookie, or an owner's JWT. Granted admins get 403, so admin can't be passed along a chain. Revoking an owner returns 400. Each change is logged with the actor (`admin-key`, `admin-session` or the owner's email), the target and the new value.
- **`findAdminAccount()`:** the account the admin key acts as: the first owner with an account, or else the first granted admin. `GET /admin/getJwt` mints a JWT for it, and the admin panel's `X-RPDR-As-Admin` calls run as it.

The JWT comes from `POST /users/auth` (log in) or `POST /users/create` (sign up). There is **no refresh token**: after an hour the user has to log in again.

**Browser sessions (#27).** The web app keeps no credential in JavaScript. `POST /users/auth` and `/users/create` set the `rpdr_session` httpOnly cookie, and leave the token out of the body when the request has the `X-RPDR-Client` header (other clients still get it). `POST /users/logout` clears it. The admin panel trades the key once at `POST /admin/session` for the `rpdr_admin_session` cookie (signed with a separate secret derived from `JWT_SECRET`, so neither token passes as the other) and ends it at `POST /admin/endSession`. Both helpers are in `src/util/credentials/authCookies.ts`.

- **CSRF guard:** a request authenticated by a cookie must also send `X-RPDR-Client`. That custom header forces a CORS preflight, which only `CORS_ORIGIN` passes. Without it, `protect` returns 403 and `protectAdmin` returns 401.
- **Cookie flags:** `HttpOnly`, `Path=/`, `Secure` in production. `AUTH_COOKIE_SAMESITE` sets `SameSite`: `lax` (default) when the web app and the API share a site (for example `app.example.com` and `api.example.com`), or `none` when they're on different sites (which forces `Secure`).
- `GET /admin/getJwt` still mints a JWT for scripts; the web admin panel uses `X-RPDR-As-Admin` instead.

## Background work (safe on several instances, #123)

- **Survey scheduler** (`util/server/surveyScheduler.ts`): a `setInterval` on every instance, every 10 minutes. Each tick first takes the `surveyScheduler` lease (`util/jobs/jobLease.ts`, a `JobLease` row with a 15-minute expiry renewed by its holder), so only one instance runs it. The holder runs the survey scoring jobs that are due (`services/surveyJob.service.ts`, #111) and prunes `WorkflowExecution` rows older than 7 days. If the holder stops, another instance takes over within 15 minutes. `computeFanSurvey` also claims each survey (`computed` false to true) in the same transaction as its point writes, so a survey is never scored twice, even by the manual route racing the scheduler.
- **Workflows** (`services/workflow.service.ts`): when an admin triggers one with `POST /admin/workflows/execute`, it runs in the background on the instance that received the request. Its steps run in order, and the first failure stops the rest. Its status is written to the `WorkflowExecution` table after every step, so `GET /admin/workflows/status/:executionId` works on any instance. The final result is also written to `WorkflowExecutionResults`.

## Logging

`util/logger/LoggerImpl.ts` exports a singleton `logger` with `error/warn/info/debug(message, context?)`. It writes JSON lines to stdout (which reaches CloudWatch via awslogs) and to `logs/app.log` (rotated to `.old`). The admin Logs tab reads that file through `log.service.ts`, so it shows **only the current container's** logs. Set the level with `LOG_LEVEL`.

## Deployment

`Dockerfile` builds in two stages: `npm ci` and `tsc`, then a production-only image. `entrypoint.sh` runs `prisma migrate deploy` and then `node dist/server.js`.

It runs on AWS ECS Fargate behind an ALB. `task-definition.json` injects `DATABASE_URL` and `JWT_SECRET` as secrets and sets `NODE_ENV`, `PORT` and `CORS_ORIGIN`. Other services:
- S3 holds database backups (`database_backup/<timestamp>/dump.json`) and look images.
- SMTP sends email.

`JWT_SECRET` is required when `NODE_ENV=production`; the server throws at startup without it.

Env vars are listed in `.env.sample`. Never commit a real `.env*` file; `.gitignore` allows only `.env.sample`.
