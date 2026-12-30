---
name: create-issue
description: Draft and file GitHub issues in the RPDR Fantasy repos (rpdr-fantasy-league, rpdr-fantasy-web, rpdr-fantasy-ios-app) using the project format (Description, Justification, Acceptance Criteria) with the right readiness, type and area labels. Use whenever someone asks to create, file, open, write or log an issue, ticket, bug, task or epic for RPDR Fantasy, to turn a plan, design doc or list of todos into issues, or when an agent finds a problem worth filing while doing other work.
---

# Create an RPDR Fantasy issue

The rules this skill follows come from [docs/workflow.md](../../../docs/workflow.md). If the two disagree, the workflow doc wins. Fix this skill in the same change. This file is identical in `rpdr-fantasy-league` and `rpdr-fantasy-web`. Change both together.

Repos: `Brandnamecarr/rpdr-fantasy-league`, `Brandnamecarr/rpdr-fantasy-web`, `Brandnamecarr/rpdr-fantasy-ios-app`. Project board: **RPDR-Fantasy-League**.

## 1. Understand the work

- Restate the request in one sentence. If you can't, ask the owner before drafting.
- **Pick the repo.** File it where the code changes. Work that spans repos (an API change plus the UI that uses it) goes in `rpdr-fantasy-league`.
- Read what the issue touches, so the Justification can point at evidence:
  - league [docs/](../../../docs/README.md) (`domain.md`, `data-model.md`, `contracts.md`, `gotchas.md`), or web `docs/` plus league's `docs/` through `../rpdr-fantasy-league`
  - the code itself: find the file and line, the error, or the doc that shows the problem. Don't guess what you can check in a minute.
  - any plan or design doc the owner pointed at
- Check for duplicates, with two or three keyword sets:
  ```sh
  gh issue list -R Brandnamecarr/<repo> --state all --search "<keywords>" --limit 20
  ```
  If one exists, propose updating it instead of filing a new one.

## 2. Size it

One issue should be one PR that someone can review in one sitting.

- More than about 6 acceptance criteria, or substantial work in several areas: split it.
- Too big to split yet: file a `type: epic` whose acceptance criteria are "sub-issues exist for ...". Epics never become `ready-for-dev`.
- Depends on an undecided product question: list it under **Open questions** in the Justification, or file the decision as its own `type: chore` issue first. An issue with open questions can't meet the definition of ready.

## 3. Draft the body

Use exactly these three `###` headings, in this order. The readiness check looks for `Description` and `Acceptance Criteria` by name, and `check-issue.cjs` also requires `Justification`. Don't add other headings: use bold labels (`**Open questions:**`) inside a section instead.

```markdown
### Description

What needs to happen. Concrete: which page, route, controller, service, model or file. Enough context that someone new could start. No "why" here.

### Justification

Why this is worth doing now: what breaks, who is affected, or what it blocks, with evidence (file:line, the exact error, a command and its output, or a doc link). Say what it unblocks (#12) or what depends on it, and what happens if nobody does this.

**Open questions:** decisions the owner must make before work starts, as a list. Write "None." if there are none.

### Acceptance Criteria

- [ ] One testable outcome per checkbox
- [ ] Written as observable behavior ("GET /leagues/:id returns 403 for non-members"), not tasks ("write the handler")
- [ ] Include the checks that prove it: league `npm run build` passes (and `npm test` once tests exist); web `npm run lint && npm test && npm run build` adds no new failures
```

Writing rules:
- Plain language, no filler.
- Every acceptance criterion must be checkable by someone other than the author. Avoid "works well", "is clean" or "is fast".
- "Investigate…", "Decide…" and "Root cause confirmed" are tasks, not outcomes. Put the decision under **Open questions** and write the end state you need checked.
- For a change to a route, response shape, enum or workflow ID, say so in the Description and include the `rpdr-fantasy-web` side (see league `docs/contracts.md`).
- Never put secrets, tokens, `.env` values, or real users' emails or personal data in an issue.
- Title: short, imperative, specific. "Show pending join requests in League settings", not "Join requests".

## 4. Pick labels

Every issue gets **exactly one** readiness label, **exactly one** type, and **at least one** area.

**Readiness:** always `needs-refinement`. Never add `ready-for-dev` or `skip-issue-check`; only the owner does.

**Type:**

| Label | Use when |
|---|---|
| `type: feature` | New behavior a user or developer can see |
| `type: bug` | Existing behavior is wrong |
| `type: refactor` | Restructuring with no behavior change |
| `type: chore` | Maintenance, ops, research, security work, or a decision to make |
| `type: epic` | Too big to build directly; will be split |

**Area:** one for each part of the project the change touches.

| Label | Touches |
|---|---|
| `area: frontend` | React web UI (`rpdr-fantasy-web`) |
| `area: backend` | Node/Express server, Prisma, database, APIs (`rpdr-fantasy-league`) |
| `area: infra` | AWS, deployment, CI/CD, tooling, `.github/` |
| `area: ios` | Swift iOS app (`rpdr-fantasy-ios-app`) |
| `area: business` | Monetization, metrics, ads, product decisions |
| `area: testing` | Tests, QA and security testing as the main work |

Only use labels that exist. List them with `gh label list -R Brandnamecarr/<repo>`. Don't create new labels without the owner's go-ahead.

## 5. Validate

Write the body to a file in `~/Desktop/projects/ai-scratchpad/rpdr-fantasy/` (not the repo, and not `/tmp`), then run from the repo root:

```sh
node .claude/skills/create-issue/check-issue.cjs ~/Desktop/projects/ai-scratchpad/rpdr-fantasy/issue-body.md "needs-refinement" "type: <type>" "area: <area>"
```

It runs the same definition-of-ready check as `sync-readiness-labels.yml`, plus the rules here. Fix everything it reports and run it again until it prints `OK`.

## 6. Show the draft and wait

Before creating anything, show the owner each issue's repo, title, labels and full body. Create only the ones they approve, with their edits. If they asked for several issues, show them all together and let them pick.

If you found the problem while doing other work, finish or pause that work first, then show the draft. Don't file silently.

## 7. Create it

```sh
gh issue create -R Brandnamecarr/<repo> \
  --title "<title>" \
  --body-file ~/Desktop/projects/ai-scratchpad/rpdr-fantasy/issue-body.md \
  --label "needs-refinement" --label "type: <type>" --label "area: <area>"
```

The board needs no manual step. Adding `needs-refinement` triggers `sync-readiness-labels.yml`, which adds the issue to the **RPDR-Fantasy-League** board in **Backlog**. If the board doesn't update, the `PROJECT_TOKEN` secret has probably expired (see workflow.md). Tell the owner rather than working around it.

**Epic children:** create each child issue first, then attach it to the epic as a sub-issue:

```sh
child_id=$(gh api repos/Brandnamecarr/<repo>/issues/<child-number> --jq .id)
gh api -X POST repos/Brandnamecarr/<repo>/issues/<epic-number>/sub_issues -F sub_issue_id="$child_id"
```

## 8. Report

Give the owner each issue's URL, its labels, and the open questions they must answer before adding `ready-for-dev`.

## Never

- Add `ready-for-dev` or `skip-issue-check`, or start work on the issue you just filed.
- Close, delete or relabel other people's issues without being asked.
- Create issues without showing the draft first.
