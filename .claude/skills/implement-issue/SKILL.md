---
name: implement-issue
description: Use when asked to implement, build, work on, pick up or start an RPDR Fantasy GitHub issue (rpdr-fantasy-league or rpdr-fantasy-web), when an issue gets ready-for-dev and should become a PR, or when /implement-issue <N> is run, including re-runs after the owner answers an open question in the issue's AI/ journal.
argument-hint: <issue-number> [--issue-repo owner/repo]
---

# /implement-issue

Runs the pipeline from a `ready-for-dev` issue to an open PR: design, independent design review, plan, worktree and branch, implement, test, then PR. The original design is in `docs/superpowers/specs/2026-11-26-implement-issue-pipeline-design.md` (league). The changes for `/work-backlog` (AI/ files, journal, no risk-gate stop) are in `specs/2026-12-04-work-backlog-design.md` in the owner's workspace.

You are the orchestrator. Run the steps below **in order**. Use the Agent tool with the named `subagent_type` for agent steps, and Bash for script steps. Don't do an agent's job yourself, and don't skip a step because the issue looks easy.

This skill often runs headless (`claude -p`, started by `/work-backlog`). **Never ask the user anything.** Every point where you would need the owner is a **needs-owner stop** (below): write the question to the journal and end the run.

## Setup

- `ARGS` = `$ARGUMENTS`. `N` is the issue number. `--issue-repo owner/repo` is given when the issue lives in another repo (a web-side run for a league issue). Otherwise the issue repo is this repo.
- Run from the owner's checkout of `rpdr-fantasy-league` or `rpdr-fantasy-web` (the folder that contains `.claude/implement-issue/`). `S` = `node .claude/implement-issue/scripts`. `J` = `node .claude/implement-issue/scripts/journal.cjs`.
- `SHORT` = `repos.<issue repo name>.short` in `.claude/implement-issue/config.json` (`league` or `web`).
- `DESIGN`, `PLAN`, `JOURNAL` = the absolute paths of `AI/plan-files/<SHORT>-<N>.md`, `AI/code-plans/<SHORT>-<N>.md` and `AI/issue-files/<SHORT>-<N>.md`. Get them with `node -e "const l=require('./.claude/implement-issue/scripts/lib.cjs');console.log(JSON.stringify(l.aiPaths('<SHORT>',<N>)))"` (fields `design`, `plan`, `journal`). The owner reads these files; they are the run's record.
- `RUN` = the absolute path of `AI/runs/<SHORT>-<N>/` (field `run` of the same command). Create it. It's scratch space for `issue.json`, reviews, verify results, testing notes and PR drafts. Never put it under `.claude/`: headless runs can't write files there.
- `IR` = `--issue-repo <owner/repo>`. Pass it to every `ready-check`, `state` and `open-pr` call when it was given.
- Paths here contain spaces, so **always wrap every path in double quotes** in commands.
- Every script prints JSON. Read `ok` and the other fields; don't parse the prose.
- Never put an issue or PR title on a command line. Pass `--title-file` instead.
- Scripts that build or test (`verify.cjs`, run by the tester) can take several minutes. Give those Bash calls `timeout: 600000`.
- Pass `DESIGN`, `PLAN`, `JOURNAL` and `RUN` to every agent you spawn, along with the inputs each step names.

## Journal

`JOURNAL` is the owner's view of the run. `journal.cjs` is the only writer of its structure: `journal.cjs log`, `journal.cjs decision`, `journal.cjs status`, `journal.cjs question` (the open question on a stop) and `journal.cjs take-decision` (reads the owner's answer on resume). Besides what the agents log themselves:
- Log each step you start and its result: `J log "JOURNAL" implement-issue "<one sentence>"`.
- Set the status with `J status "JOURNAL" "<status>" [--stopped-at <step>] [--pr <url>]`. Statuses: `running`, `needs owner`, `failed`, `waiting: web pipeline`, `PR opened (league only)`, `PR opened`. `Stopped-at` is `design`, `plan`, `verify`, `sibling` or `-`.

## Stopping

There are two kinds of stop. Both end the run. Never work around a stop. Never merge, never push to `main`, and never add `ready-for-dev` or `skip-issue-check`. The guard hook blocks these, and trying is a bug.

**Needs-owner stop** (`Stopped-at` is the step: `design`, `plan`, `verify` or `sibling`). Only for a decision that truly needs the owner.
1. Write `"RUN/question.md"` in exactly this shape:
   ```markdown
   **Stopped at:** <step> (<what happened, e.g. "failed review 3 times">)

   **Question:** <one question the owner can answer in a sentence>

   **Options:**
   1. <option>: <what it means for the code>. Trade-off: <cost or risk>.
   2. <option>: ... Trade-off: ...

   **Agent's view:** <which option you'd pick and why, or why you can't choose>

   **Evidence:** <the reviewer's findings / the planner's blocker / verify's failures / the conflicting files, quoted short>
   ```
2. `J question "JOURNAL" "RUN/question.md"`, then `J status "JOURNAL" "needs owner" --stopped-at <step>`.
3. Write `"RUN/stop.md"`: one paragraph saying the run needs a decision, the question, and that the owner answers under `## Owner decision` in `AI/issue-files/<SHORT>-<N>.md` and then runs `/work-backlog` (or `/implement-issue <N>`) again. Run `S/state.cjs comment <N> "RUN/stop.md" IR`.
4. Tell the user the same thing. End the run.

**Failed stop** (a mechanical failure, nothing for the owner to decide):
1. `J log "JOURNAL" implement-issue "failed: <the error>"`, then `J status "JOURNAL" failed`.
2. Write `"RUN/stop.md"` with which step failed and the error, and run `S/state.cjs comment <N> "RUN/stop.md" IR`.
3. Tell the user. End the run.

## Steps

**1. Ready check.** `S/ready-check.cjs <N> IR --save "RUN"`. If `ok` is false, it's a **failed stop** listing `problems` (no journal exists yet: create it first, as below).
- This writes `RUN/issue.json` (number, title, body, labels, type) and `RUN/title.txt`.
- Agents read the issue from `RUN/issue.json`. They never need `gh`.
- Create the journal if it doesn't exist: `J init "JOURNAL" --title-file "RUN/title.txt" --short <SHORT> --n <N>`. Only when `init` printed `"created": true`, run `J status "JOURNAL" running`. **Never change an existing journal's Status here:** step 2 reads it to decide how to resume. Log that the run started.
- **Web pipeline check** (league only): `git -C "<sibling path>" fetch origin main`, then `git -C "<sibling path>" ls-tree --name-only origin/main .claude/skills/implement-issue/SKILL.md`. `WEB_LIVE` is true when that prints the path. The sibling path is `repos.<repo>.sibling` in `config.json`.

**2. Resume check.** Delete `"RUN/owner-decision.md"` if it exists: an answer from an earlier stop must not steer this run (the owner's past answers stay in the journal's `## Decisions`). Then run `S/state.cjs status <N> IR` and `J show "JOURNAL"`, and use the **first** row of this table that applies:

| State | Go to |
|---|---|
| Journal `Status` is `needs owner` | `J take-decision "JOURNAL" --out "RUN/owner-decision.md"`. If `found` is false, end without changes: the owner hasn't answered. If true, `J status "JOURNAL" running`, log it, and resume at `Stopped-at`: `design` → step 3 (designer revises with the decision, review restarts at k = 1); `plan` → step 5; `verify` → step 6, then steps 7–8 with a **fresh** count of 3 implementer–tester rounds; `sibling` → the sibling side of Cross-repo with a fresh round count. Pass `RUN/owner-decision.md` to every agent from there on. |
| `pr` is set | `J status "JOURNAL" "PR opened" --pr <url>` unless the journal says `PR opened (league only)` or `Stopped-at` is `sibling`. If `DESIGN`'s `## Files` lists sibling-repo files and the sibling PR doesn't exist yet, do the sibling side (see Cross-repo). Otherwise end. |
| Journal `Status` is `waiting: web pipeline` | If `WEB_LIVE`, set `running` and continue with step 5 (the design already passed review). Otherwise end without changes. |
| `remoteBranch` is set, no PR | If `DESIGN` doesn't exist and `design` is true, `S/state.cjs get-design <N> "DESIGN" IR` (a branch from before designs moved to `AI/`). If `PLAN` is missing, run step 5. Then step 6 (it resumes and rebases the branch), then step 8 with a **fresh** loop count, starting with the tester. |
| `PLAN` exists | Step 6. |
| `DESIGN` exists and the journal logs a design-reviewer PASS for it | Step 5. |
| Anything else | Step 3. |

**3. Design and review** (at most 2 revision rounds, so 3 reviews in total).
- Spawn `designer`. Give it N, the issue repo, `RUN` (it reads `RUN/issue.json`), `DESIGN`, `JOURNAL`, the repo root, the sibling path, and `RUN/owner-decision.md` if it exists.
- For k = 1, 2, 3:
  - Run `S/risk-check.cjs --from "DESIGN" > "RUN/risk.json"`.
  - Spawn `design-reviewer` with N, `RUN`, `DESIGN`, `JOURNAL`, k and the same paths.
  - Run `S/gate.cjs "RUN/review-<k>.md" "RUN/risk.json" --out "RUN/risk-gate.json"`.
  - If `verdict` is `PASS`: `J log "JOURNAL" implement-issue "design-reviewer: PASS (round <k>)"` and go to step 4.
  - If gate's `owner` list isn't empty: **needs-owner stop** at `design`. Build the question from the `[owner]` findings and the design's `## Open questions` (its options and the designer's view).
  - If k < 3, spawn `designer` again to revise, pointing it at `RUN/review-<k>.md`.
  - If k = 3 and it still fails: **needs-owner stop** at `design`, with gate's `blocking` findings as evidence. Ask the one question whose answer would unblock the design.

**4. Risk notes and the web check.**
- Keep `RUN/risk-gate.json`. Matches don't stop the run; the `pr-author` lists them under `## Risk` in the PR.
- If `DESIGN`'s `## Files` lists sibling-repo files and `WEB_LIVE` is false: `J status "JOURNAL" "waiting: web pipeline"`, log why, and end the run (no comment, nothing for the owner to decide). `/work-backlog` retries it once web's pipeline is on `main`.

**5. Plan.** Spawn `planner` with N, `RUN`, `DESIGN`, `PLAN`, `JOURNAL`, the repo paths and `RUN/owner-decision.md` if it exists. If `PLAN` starts with `PLAN-BLOCKED:`, it's a **needs-owner stop** at `plan`, built from the planner's question, options and view.

**6. Worktree and branch.** `S/make-branch.cjs <N> --type <issue.type> --title-file "RUN/title.txt"`. Branches are always cut from, or rebased onto, a fresh `origin/main`.
- If `conflict` is true: **needs-owner stop** at `verify`, listing `files` as evidence, with the options (for example: rebuild from `main`, or the owner resolves the conflict by hand).
- If `ok` is otherwise false, it's a **failed stop** with the `error`.
- `WT` = `path`. All code changes happen in `WT`, never in the owner's checkout.

**7. Implement.** Spawn `implementer` with `WT`, `RUN`, `DESIGN`, `PLAN`, `JOURNAL`, round k = 1, and `RUN/owner-decision.md` if it exists.

**8. Test, with a fix loop** (at most 3 implementer–tester rounds).
- For k = 1, 2, 3:
  - Spawn `tester` with `WT`, `RUN`, `DESIGN`, `PLAN`, `JOURNAL` and k. It runs `verify.cjs` and writes `RUN/testing.md` and `RUN/verify-<k>.json`.
  - If `RUN/testing.md` starts with `VERDICT: PASS` **and** `RUN/verify-<k>.json` exists with `"ok": true`, go to the diff risk check below.
  - Otherwise, if k < 3, spawn `implementer` with round k+1, pointing it at `RUN/verify-<k>.json` (if it exists) and `RUN/testing.md`.
- After round 3 still failing: `S/open-pr.cjs --cwd "<WT>" --issue <N> --title-file "RUN/title.txt" --title-prefix "WIP: " --push-only IR`, then a **needs-owner stop** at `verify`. Quote verify's `failures`, name the pushed branch, and ask the question that would unblock it (for example: change the approach, relax a criterion, or fix a test environment problem by hand).
- **Diff risk check.** Run `S/risk-check.cjs --diff origin/main --cwd "<WT>" > "RUN/risk-diff.json"`. Add every match whose `file` isn't in `DESIGN`'s `## Files` list to `RUN/risk-gate.json`'s `matches`, and to `DESIGN`'s `## Files` marked `(added during implementation)`. Log them. Don't stop.

**9. PR.**
- Spawn `pr-author` with `WT`, `RUN`, `DESIGN`, `PLAN`, `JOURNAL` and N. It reads `RUN/risk-gate.json` for the `## Risk` section.
- `S/open-pr.cjs --cwd "<WT>" --issue <N> --title-file "RUN/pr-title.txt" --body "RUN/pr.md" IR`.
- If `ok` is false, re-run `pr-author` once with the `problems`, then try again once. If it still fails, it's a **failed stop**.
- On success: `J status "JOURNAL" "PR opened" --pr <url>` (or `"PR opened (league only)" --stopped-at sibling` when the sibling side is still to do), log it, and `git worktree remove "<WT>"`. Report the PR URL, the verify summary, any `unplanned` files and any `dependencies`.

## Cross-repo issues

When `DESIGN`'s `## Files` names files in the sibling repo (and `WEB_LIVE` is true):
- Steps 1–5 run once, in the repo the issue lives in (league). The design and plan cover both repos.
- Step 6: run `make-branch.cjs` a second time, with `--cwd "<sibling repo path>" --issue-repo <league owner/repo>`. That gives `WT_SIBLING`. A `conflict` there is a needs-owner stop at `sibling`.
- Steps 7–8: pass both `WT` and `WT_SIBLING` to the implementer and tester. The tester verifies both.
- Step 9: open the league PR first. Then the sibling PR:
  - Run `pr-author` for the sibling, writing `RUN/pr-sibling.md` and `RUN/pr-title-sibling.txt`, with `Closes <league-owner>/<league-repo>#<N>`.
  - Run `node .claude/implement-issue/scripts/open-pr.cjs --cwd "<WT_SIBLING>" --issue <N> --issue-repo <league owner/repo> --title-file "RUN/pr-title-sibling.txt" --body "RUN/pr-sibling.md"` **from the sibling repo's checkout**, so its own scripts and config apply.
  - When both PRs are open: `J status "JOURNAL" "PR opened" --pr <league PR url>`, and log the sibling PR URL.
- If the league side passes but the sibling side hits the round limit: open the league PR, push the sibling branch with `--push-only`, set `J status "JOURNAL" "PR opened (league only)" --stopped-at sibling`, then a **needs-owner stop** at `sibling` with verify's failures. A re-run from league sees the league PR open and does only the sibling side.

## Limits and cost

- 2 design revisions. 3 implementer–tester rounds. Every agent has its own `maxTurns`.
- Every agent runs Opus 5.5. A full run costs several Opus sessions, so don't re-run steps whose output already exists in `RUN/` or `AI/` when resuming.
- `/work-backlog` runs this headless with a time limit and a budget cap. Keep moving: log, decide, and stop only for the owner when a stop above says so.
