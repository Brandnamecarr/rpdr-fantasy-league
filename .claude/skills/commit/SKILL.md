---
name: commit
description: Commit work in the rpdr-fantasy-league repo with a message built from a diff of what changed on the current branch, grouped by area (api, db, workflows, infra, docs). Use whenever someone asks to commit, make a commit, save their work to git, or write a commit message for rpdr-fantasy-league.
---

# Commit rpdr-fantasy-league work

The rules this skill follows come from [docs/workflow.md](../../../docs/workflow.md) and the root [CLAUDE.md](../../../CLAUDE.md). If they disagree with this skill, they win. Fix this skill in the same change.

This skill only commits. It never pushes, opens a PR or merges.

## 1. Check where you are

```sh
git branch --show-current
git status --short
```

- **On `main`:** stop. Work happens on a branch named `<type>/<issue-number>-<short-description>` (e.g. `feature/95-user-metrics`), for an issue labeled `ready-for-dev`. Ask the owner which issue the work belongs to and offer to create the branch with `git switch -c <name>`; the uncommitted changes come along. Commit on `main` only if the owner explicitly says to in this conversation. `main` is protected, so such a commit can't be pushed anyway.
- **Nothing to commit:** say so and stop.

## 2. Build the diff

Collect two views. The **branch diff** shows everything this branch changes compared with `main`. The **commit diff** is what this commit will add. On a branch's first commit they're the same.

```sh
BASE=$(git merge-base origin/main HEAD)

# Branch so far: earlier commits on this branch
git log --oneline $BASE..HEAD
git diff --stat $BASE..HEAD

# This commit: staged changes, or everything if nothing is staged
git diff --cached --stat
git diff --stat
git status --short          # includes untracked files, which diff doesn't show
```

Then read the actual changes, not just the stats: `git diff --cached` (or `git diff`), and open any new untracked files. For large diffs, read file by file. Don't write the message from file names alone.

**Deciding what goes in:**
- If something is already staged, commit exactly what's staged. Don't add more.
- If nothing is staged, stage the files that belong to this piece of work by name (`git add <paths>`). Avoid `git add -A` and `git add .`.
- If the changes cover unrelated work (e.g. a route fix and an unrelated doc rewrite), suggest separate commits and ask which to do first.

**Never commit:**
- `.env` or `.env.*` files other than `.env.sample`
- `.claude/settings.local.json`
- `*.pem` keys, database URLs with passwords, JWT secrets, AWS keys, SMTP credentials, or anything else that looks like a secret
- `dist/`, `logs/`, `node_modules/`, or other generated files

If any of these show up, leave them unstaged and tell the owner.

## 3. Write the message

Group the changes by area, using the repo layout:

| Area | Paths |
|---|---|
| `api` | `src/app.ts`, `src/routes/`, `src/controllers/`, `src/services/`, `src/types/`, `src/util/`, `src/enums/` |
| `db` | `prisma/` (schema, migrations), `src/db/` |
| `workflows` | `src/workflows/` |
| `tests` | `src/__tests__/` |
| `infra` | `.github/`, `Dockerfile`, `entrypoint.sh`, `task-definition.json`, `*.sh`/`*.bat` scripts, root config (`package.json`, `package-lock.json`, `tsconfig.json`, `jest.config.js`) |
| `docs` | `docs/`, `README.md`, `CLAUDE.md`, `.claude/` |

Format:

```
<type>(<area>): <what this commit does, imperative, ≤ 72 chars>

<1–3 sentences on why: the problem the issue describes, or the acceptance criterion it satisfies.>

- <area>: <change, phrased as what it does now, not which file was touched>
- <area>: <change>

Refs #<issue>
<attribution trailer, if the session's instructions call for one>
```

Rules:
- **type** comes from the branch prefix: `feature` → `feat`, `bug` or `fix` → `fix`, `refactor` → `refactor`, `chore` → `chore`. Use `docs` when the commit only touches docs.
- **area** in the subject is the main area changed. If several areas are equally involved, leave it out: `feat: ...`.
- **Subject** describes the change from the user's or developer's point of view: "Let league owners approve join requests", not "Update league.controller.ts".
- **Body bullets** come from the commit diff, one per meaningful change, grouped by area in the table's order. Skip trivial noise (formatting, lockfile churn) unless it's the whole point.
- **Branch context:** if the branch already has earlier commits, read their messages and don't repeat them. Describe only what this commit adds on top.
- **Refs:** take the issue number from the branch name (`feature/95-...` → `Refs #95`). Use `Refs`, not `Closes`. The PR closes the issue.
- **Contract changes:** if the commit changes a route, request or response shape, enum or workflow ID (see [docs/contracts.md](../../../docs/contracts.md)), add a bullet saying so, and remind the owner that `rpdr-fantasy-web` must be updated to match.
- Plain language, no filler. Short commits can skip the bullets: a subject plus one line of why is fine.

## 4. Commit

If `src/`, `prisma/` or root config changed, build first:

```sh
npx prisma generate     # only needed if prisma/schema.prisma changed
npm run build
```

If `src/__tests__/` exists, also run `npm test`. If either fails, show the errors and ask whether to fix them or commit anyway. Don't skip them silently.

Commit with a heredoc so line breaks survive:

```sh
git commit -F - <<'EOF'
feat(api): let league owners approve join requests

Owners of private leagues had no way to vet who joins (#95).

- api: POST /leagues/:id/requests/:requestId/approve adds the user to the league
- db: add LeagueJoinRequest model and migration
- docs: document the new route in contracts.md

Refs #95
EOF
```

- Never use `--no-verify`, `--amend` or `git commit -a` unless the owner asks.
- If a hook fails, fix the cause and make a new commit. Don't bypass the hook.

## 5. Report

Show the owner:
- the commit hash and subject (`git log --oneline -1`)
- the full message
- anything left uncommitted, and why

Don't push. If they want to push or open a PR, that's a separate request.
