# Development workflow

> How work moves from idea to merged code in the RPDR Fantasy repos. These rules apply to people and AI agents alike.
> This file is identical in `rpdr-fantasy-league`, `rpdr-fantasy-web` and `rpdr-fantasy-ios-app`. Change all three together.

## The one rule

**Nothing gets worked on unless its issue is labeled `ready-for-dev`.**

No branch, no code, no PR for an issue labeled `needs-refinement` or with no readiness label. If the work you want to do has no ready issue, the next step is refining an issue, not writing code. Automation enforces this rule (see [Enforcement](#enforcement)).

## Issues

### Where to file

File the issue in the repo whose code changes. For work that spans repos (an API change plus the UI that uses it), file one issue in `rpdr-fantasy-league` and reference it from the PRs in the other repos.

### Writing an issue

Use **New issue** on GitHub. The form has two required sections:

- **Description:** what needs to happen and why, with any context, screenshots or links.
- **Acceptance Criteria:** one checkbox per testable outcome. If you can't write a checkbox for it, the issue isn't understood yet.

Issues created from the CLI or API skip the form. Use the same `### Description` and `### Acceptance Criteria` headings by hand. AI agents in `rpdr-fantasy-league` and `rpdr-fantasy-web` use the `create-issue` skill (`.claude/skills/create-issue/`). It writes the issue with `### Description`, `### Justification` and `### Acceptance Criteria` headings, validates the body and labels, and shows the owner the draft before creating it.

### Labels

Every issue gets exactly one readiness label, exactly one type, and at least one area.

| Group | Label | Meaning |
|---|---|---|
| Readiness | `needs-refinement` | Not ready to build: missing detail, decisions or scoping. Every new issue starts here. |
| | `ready-for-dev` | Meets the definition of ready below. Only the owner applies it. |
| Type | `type: feature` | New functionality or an enhancement |
| | `type: bug` | Something is broken |
| | `type: refactor` | Cleanup or restructuring with no behavior change |
| | `type: chore` | Maintenance, ops, research or security work with no feature change |
| | `type: epic` | Too big to build directly. Break it into smaller issues. Epics never become `ready-for-dev`. |
| Area | `area: frontend` | React web UI (`rpdr-fantasy-web`) |
| | `area: backend` | Node/Express server, database, APIs (`rpdr-fantasy-league`) |
| | `area: infra` | AWS, deployment, CI/CD, tooling |
| | `area: ios` | Swift iOS app (`rpdr-fantasy-ios-app`) |
| | `area: business` | Monetization, metrics, ads, product decisions |
| | `area: testing` | Tests, QA and security testing |
| Override | `skip-issue-check` | On a PR only: skips the linked-issue rule for housekeeping (docs, templates, config). Owner-only. |

The readiness labels are mutually exclusive. Adding one removes the other automatically.

### Definition of ready

An issue can be labeled `ready-for-dev` only when all of these are true:

1. **The description** says what and why, clearly enough that someone new could start.
2. **The acceptance criteria** have at least one filled-in `- [ ]` item, and every item can be tested.
3. **There's exactly one `type:` label**, and it isn't `type: epic`.
4. **There's at least one `area:` label.**
5. **No open questions or blockers.** Design decisions are made, and any issue it depends on is done.

Automation checks 1 to 4 (whether those sections and labels exist and aren't empty). Number 5, and whether the content is actually good, is the owner's call when applying the label.

### Lifecycle and the project board

Issues appear on the **RPDR-Fantasy-League** project board automatically. The readiness labels drive the first two columns:

| Column | What it means | How an issue gets there |
|---|---|---|
| **Backlog** | Needs refinement | New issues, or `needs-refinement` added |
| **Ready** | Can be picked up | `ready-for-dev` added and the definition-of-ready check passed |
| **In progress** | Someone is building it | Move it manually when work starts |
| **In review** | A PR is open | Move it manually when the PR opens |
| **Done** | Merged and closed | Automatic when the issue closes |

## Branches and pull requests

### Branches

Branch from `main` and name the branch `<type>/<issue-number>-<short-description>`:

```
feature/95-user-metrics
bug/72-notification-center
refactor/59-logger-service-name
chore/78-security-test
```

### Pull requests

- **Open the PR into `main`.**
- **Fill in every section of the PR template:**
  - **Title**
  - **Related Issue:** `Closes #123`, or `Closes owner/repo#123` for an issue in another repo. "Closes" closes the issue automatically on merge.
  - **What Changed:** one bullet per change.
  - **Proof of Testing:** one checkbox per thing tested, with steps and results.
- **Check that the build passes before opening the PR.** See the repo's `CLAUDE.md` for the exact commands. `ci.yml` runs them again on the PR.
- **One issue per PR** where possible. Keep PRs small enough to review in one sitting.

## AI agents

AI agents (Claude Code and others) follow everything above. Specifically:

**Agents may, without asking:**
- read issues, PRs, code and the board
- create issues using the Description and Acceptance Criteria format, labeled `needs-refinement` plus one `type:` and at least one `area:` label, following the `create-issue` skill where the repo has it
- improve an issue's description and acceptance criteria, and suggest that it's ready
- pick up an issue that is **already** labeled `ready-for-dev`: create the branch, implement, test, and open a PR that follows the template (in `rpdr-fantasy-league` and `rpdr-fantasy-web`, with `/implement-issue`)
- move the issue they're working on to **In progress** or **In review**

**Agents must not, unless the owner explicitly asks in the current conversation:**
- start work on an issue that isn't labeled `ready-for-dev`
- add `ready-for-dev` or `skip-issue-check`
- merge PRs or push to `main` (force-pushing their own issue branch is fine)
- delete issues, branches or labels
- change repository settings, secrets or workflows

When asked to work on something that has no ready issue, an agent says so and offers to help refine the issue instead.

### The /implement-issue pipeline

In `rpdr-fantasy-league` and `rpdr-fantasy-web`, run `/implement-issue <N>` in Claude Code to take a `ready-for-dev` issue to a PR. `/work-backlog` (below) runs it for every eligible issue. The skill (`.claude/skills/implement-issue/`) runs these steps in order:

1. **Ready check:** the issue must be open, labeled `ready-for-dev`, and pass the definition of ready.
2. **Design:** the `designer` agent writes the approach to `AI/plan-files/<repo>-<N>.md`, maps each acceptance criterion to it, and lists every file it will touch. It decides anything a reasonable engineer could, and records the call in the journal.
3. **Design review:** the `design-reviewer` agent checks the design in a fresh context, against the issue, the docs and the code. A failed design is revised at most twice. A question only the owner can answer stops the run at once.
4. **Risk notes:** a design or diff that matches a rule in `.claude/implement-issue/risk-rules.md` (API contract, schema and migrations, auth) doesn't stop the run. Every match is listed in the PR's `## Risk` section, so the owner knows where to look.
5. **Plan:** the `planner` agent writes the file-by-file steps and a test for each criterion to `AI/code-plans/<repo>-<N>.md`.
6. **Branch:** a new branch `<type>/<N>-<slug>` from a fresh `origin/main`, in its own worktree under `../.worktrees/`. A resumed branch is rebased onto `origin/main`. The owner's checkout is never switched.
7. **Implement and test:** the `implementer` and `tester` agents take turns, at most 3 rounds. `verify.cjs` builds, lints and tests, and fails on anything `main` doesn't already fail on, on fewer tests, or on a new `.skip`/`.only`.
8. **PR:** the `pr-author` agent fills in the template, and the PR opens into `main`. Nothing merges it.

**The journal.** Every issue has a journal at `AI/issue-files/<repo>-<N>.md` (`AI/` is the folder next to the repos). It has a status line, `## Logs` (what each agent did, as it worked), `## Decisions` (key calls and why), `## Open question` and `## Owner decision`. Only `journal.cjs` writes its structure; agents never write under `## Owner decision`.

**Stops.** The run stops for the owner only when it truly needs a decision: the design fails review 3 times or raises an owner-only question, the planner can't build the design, tests still fail after 3 rounds, or a rebase onto `main` conflicts. It writes the question, the options with trade-offs and the agent's view under `## Open question`, sets the status to `needs owner`, and leaves a short comment on the issue. To answer, write your decision under `## Owner decision` and run `/work-backlog` (or `/implement-issue <N>`) again: it resumes from the step that stopped. Mechanical failures (a script error) set the status to `failed` and are retried on the next run.

Agents may add or upgrade npm packages; the PR lists each one. All agents run Claude Opus 5.5.

`.claude/settings.json` allows every command and tool without a prompt, so headless runs never stall. A `PreToolUse` hook (`.claude/implement-issue/scripts/guard.cjs`) and the deny list block only merging PRs, pushing to `main` (including force-pushing or deleting it), and adding `ready-for-dev` or `skip-issue-check`. Both apply to every Claude Code session in these repos, the owner's included. **This means agents can run any other command on the owner's machine** (including deleting files and anything `gh` or the AWS CLI can do), which the owner chose so runs stay autonomous.

### /work-backlog

In `rpdr-fantasy-league`, run `/work-backlog` in Claude Code to take every eligible `ready-for-dev` issue in league and web to a PR, one at a time. It exits when nothing eligible is left. `/work-backlog --dry-run` lists what would run and what's skipped, without starting anything.

- **One issue at a time.** Each runs as a headless `claude -p "/implement-issue <N>"` in its own repo, with a 45-minute limit and a $25 budget cap (`.claude/work-backlog/config.json`). League issues go first, oldest first. On macOS the loop holds `caffeinate -i` while it runs, so the Mac doesn't idle-sleep mid-issue. Time asleep would still count against the 45 minutes.
- **Eligible:** open, labeled `ready-for-dev`, not `type: epic`, with no open PR that closes it, and not already tried in this run. Its journal is missing, or says `running`, `failed` or `timed out` (retried once per run), or `needs owner` with a decision written under `## Owner decision`.
- **Never touched:** issues without `ready-for-dev`, and issues waiting on an owner decision. `rpdr-fantasy-ios-app` is out of scope.
- **Watch-only:** a repo whose `main` doesn't have `/implement-issue` yet is listed in the summary but not run.
- **Files:** `AI/plan-files/` (designs), `AI/code-plans/` (implementation plans), `AI/issue-files/` (journals), and `AI/runs/` (raw run output, one summary table per run, and each issue's scratch files in `AI/runs/<repo>-<N>/`).
- **Progress:** while an issue runs, the loop checks its journal every 15 seconds and prints each new step the pipeline logs, so the session shows which step it's on.
- **Stopping:** say "stop" to the session (it creates `AI/runs/STOP`), or press Ctrl+C in a terminal. The whole run ends within 15 seconds: the issue in progress is killed, marked `failed: stopped by owner`, and retried on the next run.

## Enforcement

GitHub Actions in each repo enforce these rules. The checks live in `.github/scripts/workflow-checks.cjs`.

| Workflow | When it runs | What it enforces |
|---|---|---|
| `sync-readiness-labels.yml` | An issue gets `ready-for-dev` or `needs-refinement` | Checks the definition of ready (1 to 4). If the check fails, it swaps the label back to `needs-refinement` and comments with what's missing. It keeps the labels mutually exclusive and moves the card between Backlog and Ready. |
| `pr-checks.yml` | A PR is opened, edited, pushed to, or relabeled | Fails the check unless the PR links an issue labeled `ready-for-dev` and fills in **What Changed** and **Proof of Testing**. The owner's `skip-issue-check` label skips the issue-link rule. So do docs PRs that `doc-sync.yml` opens. |
| `ci.yml` (`rpdr-fantasy-league` and `rpdr-fantasy-web` only) | A PR is opened or pushed to, and every push to `main` | Builds and tests the code. League runs **Build** (`npm run build`) and **Test** (`npm test`, skipped until the first backend test exists). Web runs **Build**, **Lint** (`npm run lint`) and **Test** (`npm test`). |
| `doc-sync.yml` (`rpdr-fantasy-league` and `rpdr-fantasy-web` only) | A PR merges into `main` | Claude reads the merge diff and fixes the `docs/` files it made wrong. If any doc changed, the workflow opens a PR from `docs/sync-pr-<N>` and links it on the merged PR. It skips docs-only PRs and its own PRs, keeps only edits under `docs/`, and never edits this file. |

Board sync uses the `PROJECT_TOKEN` repo secret, a classic token with the `project` scope. If board moves stop working, the token has probably expired. Generate a new one and update the secret in all three repos.

### Branch protection

`main` in `rpdr-fantasy-league` is protected:

- Every change goes through a PR. Nobody can push to `main` directly, the owner included.
- These checks must pass before merging: **Linked ready-for-dev issue and filled-in template** (`pr-checks.yml`), **Build** and **Test** (`ci.yml`).
- Open review conversations must be resolved before merging. No approving review is required, since there's one owner.
- Force-pushing to `main` and deleting it are blocked.

`rpdr-fantasy-web` is a private repo on GitHub Free, which doesn't support branch protection. There, the checks run and report but don't block merging. `rpdr-fantasy-ios-app` isn't protected yet.

If you rename a job in `ci.yml` or `pr-checks.yml`, update the required checks under Settings → Branches in the same change, or every PR will wait for a check that never reports.

### Doc sync

Docs PRs from `doc-sync.yml` are opened by `github-actions[bot]`. Review them like any other PR: check each edit against the code, then merge or close. Nobody, the workflow included, merges them automatically. Fixing a doc in your own PR is still the rule. Doc sync catches what slips through.

Doc sync needs two things in each repo that runs it: the `ANTHROPIC_API_KEY` repo secret, and **Allow GitHub Actions to create and approve pull requests** turned on under Settings → Actions → General. Every merge that touches code costs one Claude run.

GitHub doesn't start other workflows for PRs that `github-actions[bot]` opens, so `pr-checks` and `ci` don't run on a docs PR until something new happens to it. In `rpdr-fantasy-league` those checks are required, so close and reopen the docs PR (or push to its branch) to start them before merging.
