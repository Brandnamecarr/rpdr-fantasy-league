# rpdr-fantasy-league

Express + Prisma + PostgreSQL backend for RPDR Fantasy. The frontend lives in the sibling repo `../rpdr-fantasy-web`.

**Start with [docs/README.md](docs/README.md).** It covers the domain, architecture, data model, API contracts, gotchas and recipes.

**Before starting any work, read [docs/workflow.md](docs/workflow.md).** Only work on issues labeled `ready-for-dev`. Never add `ready-for-dev` or `skip-issue-check` yourself, and never merge a PR unless the owner asks.

**To file an issue, use the `create-issue` skill** ([.claude/skills/create-issue/SKILL.md](.claude/skills/create-issue/SKILL.md)). It shows you the draft first, labels the issue `needs-refinement`, and the owner adds `ready-for-dev` once it's good.

**To design an issue with the owner first, run `/plan-task <N>`.** **To implement a `ready-for-dev` issue, run `/implement-issue <N>`.** Both are global skills (`~/.claude/skills/`), installed only on the owner's machine and driven by this project's [.claude/pipeline.md](.claude/pipeline.md) profile and [.claude/pipeline.json](.claude/pipeline.json). `/implement-issue` designs, reviews, plans, implements, tests and opens the PR, and keeps its design, code plan and journal in `AI/` next to the repos. It stops only for a real owner decision, written to the issue's journal in `AI/issue-files/`.

**To work through every `ready-for-dev` issue, run `/work-backlog`.** It runs `/implement-issue` on each eligible issue in league and web, one at a time, each in its own headless session, until none are left.

Rules that matter most:
- Layers: `routes/` → `controllers/` → `services/` → `prisma`. See [docs/style.md](docs/style.md) and follow it rather than the nearest legacy file.
- Take the caller's identity from `req.user.email`, never from the body or query. Emails are stored UPPERCASE.
- Any change to a route, response shape, enum or workflow ID must be mirrored in `rpdr-fantasy-web`. See [docs/contracts.md](docs/contracts.md).
- Never log passwords or tokens. Never commit `.env*` files except `.env.sample`.
- Backend tests are few: Jest runs `src/__tests__/` (`npm test`). Check that `npm run build` and `npm test` pass after every change.
- If code and docs disagree, trust the code and fix the doc in the same change.
- Scratch files (drafts, issue or PR bodies, throwaway scripts, command output) go in `~/Desktop/projects/ai-scratchpad/rpdr-fantasy/`, never in the repo or `/tmp`.
