---
name: ship
description: Commit rpdr-fantasy-league work using the commit skill, then push the branch to GitHub. Use whenever someone asks to ship, commit and push, or push their work for rpdr-fantasy-league.
---

# Ship rpdr-fantasy-league work

Commit with the [commit skill](../commit/SKILL.md), then push the branch. The rules come from [docs/workflow.md](../../../docs/workflow.md) and the root [CLAUDE.md](../../../CLAUDE.md). If they disagree with this skill, they win. Fix this skill in the same change.

This skill commits and pushes. It never opens a PR, merges, or pushes to `main`.

## 1. Commit

Follow every step of [commit/SKILL.md](../commit/SKILL.md): check the branch, build the diff, write the message, commit.

- If the commit skill stops (on `main`, nothing new to commit, secrets found, the build fails and the owner doesn't say to continue), stop here too. Don't push.
- **Exception:** if there's nothing new to commit but the branch has commits that haven't been pushed (step 2 shows them), skip to step 2 and push those.

## 2. Check before pushing

```sh
BRANCH=$(git branch --show-current)
git fetch origin
git status -sb                                   # ahead/behind summary
git log --oneline origin/$BRANCH..HEAD 2>/dev/null || git log --oneline $(git merge-base origin/main HEAD)..HEAD
```

Stop and ask the owner if any of these are true:
- **The branch is `main`.** Never push to `main`. It's protected (PRs only, admins included), and workflow.md forbids it for agents.
- **The remote branch has commits you don't have** (`behind` in the status). Offer `git pull --rebase origin $BRANCH`, and resolve conflicts with the owner. Never force-push.
- **Nothing to push** (not ahead). Say so and stop.

If `src/`, `prisma/` or root config changed on the branch, run the checks that branch protection requires (CI's **Build** and **Test** jobs):

```sh
npx prisma generate
npm run build
npm test            # only if src/__tests__/ exists; CI skips Test until it does
```

If any fail, show the errors and ask whether to fix them or push anyway. Don't skip them silently.

## 3. Push

```sh
# First push of this branch: set the upstream
git push -u origin $BRANCH

# Later pushes
git push
```

- Never use `--force`, `--force-with-lease` or `--no-verify` unless the owner asks in this conversation.
- If the push is rejected, read the error. Usually it's step 2's "behind" case. Don't retry with force.

## 4. Report

Show the owner:
- the commits that were pushed (`git log --oneline` for the pushed range)
- the branch on GitHub: `https://github.com/Brandnamecarr/rpdr-fantasy-league/tree/<branch>`
- whether a PR already exists: `gh pr list -R Brandnamecarr/rpdr-fantasy-league --head <branch>`

If there's no PR, offer to open one. Opening a PR is a separate request. It must fill in every section of `.github/pull_request_template.md` and link a `ready-for-dev` issue with `Closes #N`, or `pr-checks` fails (see workflow.md). If the branch changed an API contract, also remind the owner that `rpdr-fantasy-web` needs a matching PR.
