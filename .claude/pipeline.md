# Pipeline profile: RPDR Fantasy

Read this first. This file is identical in `rpdr-fantasy-league` and `rpdr-fantasy-web`; change both together.

## Repos
- `rpdr-fantasy-league`: Express + Prisma + PostgreSQL backend. Owns the domain glossary, data model and API contracts (`docs/`).
- `rpdr-fantasy-web`: React 19 + Vite frontend.
- A change to a route, response shape, enum or workflow ID touches both repos; it runs as a league issue with both repos in `## Files`.
- `rpdr-fantasy-ios-app` is not supported. Treat iOS items in issues, docs or acceptance criteria as not applicable; don't plan or file follow-ups for it.

## Read before designing (only what applies)
- League: `docs/README.md`, then `architecture.md`, `style.md`, `gotchas.md`, `domain.md`, `data-model.md`. `docs/contracts.md` whenever a route, shape, enum or workflow ID may change. `docs/recipes/` for a matching recipe.
- Web: `docs/README.md`, `architecture.md`, `style.md`, plus league `docs/gotchas.md`.

## Code rules
- League layers: `routes/` → `controllers/` → `services/` → `prisma`. Follow `docs/style.md`, not the nearest legacy file.
- Caller identity comes from `req.user.email`, never the body or query. Emails are stored UPPERCASE.
- Web: endpoint URLs only from `src/components/utilities/constants.ts`, called through `getDataFromServer`/`postDataToServer` (`util.ts`) or `adminFetch` in the admin panel.
- Web `src/components/utilities/types.ts` is a hand-made copy of backend shapes; check it against `rpdr-fantasy-league/prisma/schema.prisma` when touched.
- `components/Admin/WorkflowsTab.tsx` forms are keyed on workflow IDs that must match league `src/workflows/`.
- Never log passwords or tokens. If code and docs disagree, trust the code and fix the doc in the same change.

## Tests
- League: Jest, `src/__tests__/**/*.test.ts`; mock Prisma with `jest-mock-extended`. Build check: `npm run build`.
- Web: Vitest + Testing Library, next to the existing tests in `src/test/`. Build check: `npm run build`; lint: `npm run lint`.
- verify runs league build + jest (strict) and web build + eslint + vitest (only new failures count).

## Never
- Never commit `.env*` except `.env.sample`. Never touch production (the EC2 host, its database, S3 backups).
