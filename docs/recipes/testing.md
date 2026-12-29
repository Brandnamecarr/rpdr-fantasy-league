# Recipe: Write and Run Backend Tests

> Jest with `ts-jest`. Tests live in `src/__tests__/*.test.ts` (`jest.config.js`). CI runs them on every PR (`ci.yml`).

## Run

```bash
npm test                                   # every suite
npx jest src/__tests__/scoringRerun.test.ts   # one file
npx jest -t "rescoreEpisode"               # tests whose name matches
```

`npm run build` must pass too. Run both before opening a PR.

## No database needed

`npm test` never touches a real database (`src/__tests__/migration/` is left out). Each file mocks the Prisma client with only the models and methods its code calls:

```ts
jest.mock('../db/prisma.client', () => ({
    __esModule: true,
    default: {
        $transaction: jest.fn(),
        roster: { findMany: jest.fn(), update: jest.fn() },
    },
}));
jest.mock('../util/logger/LoggerImpl', () => ({
    __esModule: true,
    default: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
```

- **Transactions:** make `$transaction` run its callback against the same mock, so interactive and batch transactions both work:
  ```ts
  db.$transaction.mockImplementation(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as unknown[]));
  ```
- **Raw SQL:** `$queryRaw` and `$executeRaw` receive the template's string parts as their first argument. Join them to assert on the SQL (see `multiInstanceJobs.test.ts`).
- **Mutated arguments:** Prisma serializes its arguments when called, but a Jest mock keeps a reference. If the code changes an object after passing it, copy it in a `mockImplementation` (see `multiInstanceJobs.test.ts`).
- A model the code calls but the mock lacks fails with `TypeError: tx.<model>.<method> is not a function`. Add the method to the mock.

For rows in the #117 shape (IDs plus relation includes), build them with `src/__tests__/helpers/relationRows.ts` (`leagueRow`, `rosterRow`, `queenFindMany`, …) instead of writing them by hand.

## Migration test (real Postgres)

`src/__tests__/migration/realRelations.migration.test.ts` runs the #117 migration on a real database: it loads old-shape data (`fixture.sql`), migrates, checks every table, calls real services, and checks that a failing preflight or a late error changes nothing. It is not part of `npm test` or CI. Run it with a URL to any database on a server where you may create databases; it makes and drops its own:

```bash
MIGRATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/postgres npm run test:migration
```

Without the variable, the suite is skipped.

## Testing routes

There are two ways, from lightest to fullest:

1. **Call the controller directly** with a fake `req` and a mock `res`, then assert on `res.status` and `res.json`. Put the caller on `req.user` to test identity from the JWT. Most tests do this (`scoringRerun.test.ts`, `rescoreAndCloseSeason.test.ts`).
   ```ts
   const mockRes = () => {
       const res = {} as Response & { status: jest.Mock; json: jest.Mock };
       res.status = jest.fn().mockReturnValue(res);
       res.json = jest.fn().mockReturnValue(res);
       return res;
   };
   ```
2. **Start the real Express app** on a random port and call it with `fetch`, when middleware, cookies or headers matter (`cookieAuth.test.ts`). Import `app` after setting any env vars it reads at load time, such as `ADMIN_API_KEY` and `ADMIN_EMAIL`.

To check a route is admin-only without the full app, find it on the router and check its handlers include `requireAdmin` (see `rescoreAndCloseSeason.test.ts`), then test `requireAdmin` itself returns 403 for a non-admin.

## What the suite pins

| Behavior | File |
|---|---|
| Identity comes from the JWT, not the body or query | `identityAndQueenCount.test.ts` |
| Admin-only routes reject non-admins (owner-only routes reject non-owners: `ownerTools.test.ts`) | `rescoreAndCloseSeason.test.ts` |
| User endpoints never return `password` | `createUser.test.ts` |
| `weeklyUpdate` and `weeklySurvey` can't double-score | `scoringRerun.test.ts` |
| Rescoring, Close season, survey history | `rescoreAndCloseSeason.test.ts` |
| Invite links and joining without approval | `inviteLink.test.ts` |
| Point adjustments, the 0 floor and undo | `pointAdjustment.test.ts` |
| Admin-only reads, members-only league reads, no emails on the Leaderboard (#169) | `objectLevelAuth.test.ts` |
| Scheduler lease and workflow status in the database | `multiInstanceJobs.test.ts` |
| Views and resolvers, `addBracket`, all-or-nothing restore (#117) | `realRelations.test.ts` |
| The audit script matches the migration's preflight | `relationsAudit.test.ts` |
