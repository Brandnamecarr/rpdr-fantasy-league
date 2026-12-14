---
name: work-backlog
description: Use when the owner runs /work-backlog, or asks to work through, burn down or start agents on every ready-for-dev issue in the RPDR Fantasy backlog (league and web). Takes each eligible issue to a PR, one at a time, until none are left.
argument-hint: [--dry-run]
---

# /work-backlog

Starts the backlog loop and relays what it does. The loop is `.claude/work-backlog/run.cjs`. It:
- lists open `ready-for-dev` issues in league and web;
- runs one headless `claude -p "/implement-issue <N>"` at a time (45-minute limit, $25 budget cap per issue);
- writes each issue's journal in `AI/issue-files/`;
- exits when nothing eligible is left.

The rules are in `docs/workflow.md` under "/work-backlog".

This skill never starts, retries or fixes issues itself. The script decides what runs; you relay it.

## Start

Run from the league checkout (the folder that holds `.claude/work-backlog/`). Start it with **Monitor**, so each printed line reaches you as an event:

```
node .claude/work-backlog/run.cjs $ARGUMENTS
```

- `--dry-run` lists what would run, in order, and what's skipped and why. It starts and writes nothing.
- Tell the owner in one line that it started, and that they can say "stop" at any time.

## Relay

Every event line already holds what the owner needs: the link, the question or the cause. Relay each one as it arrives, in one line, with nothing added:
- `▶` an issue started.
- `…` progress: the step the pipeline just logged (design, review, plan, implement, test, PR). Relay it as is.
- `✔` a PR opened. Include the link.
- `⏸` the issue needs the owner, or is waiting for web's pipeline. The line holds the question and the journal path. The owner answers under `## Owner decision` in that file, and the next `/work-backlog` run picks it up.
- `✖` the issue failed. The line holds the cause.
- `⌛` the issue timed out.
- `·` (dry run or skip) relay as a short list.

At the end the script prints a summary table and saves it to `AI/runs/<timestamp>.md`. Show the table once.

## Stop

When the owner says stop, create the stop file `AI/runs/STOP`:

```
node -e "const p=require('./.claude/implement-issue/scripts/lib.cjs').aiPaths('x',0).runs; require('fs').mkdirSync(p,{recursive:true}); require('fs').writeFileSync(p+'/STOP','')"
```

Within 15 seconds the loop kills the issue in progress, starts no new one, writes the summary and exits. The killed issue's journal says `failed: stopped by owner`, and the next run retries it. The stop file is removed on the next start.

## Keep this session small

This session runs for hours, so it holds only the event lines and your one-line relays.
- Don't read journals, `AI/runs/*.jsonl` logs, designs or PRs while the loop runs, and don't check on the loop between events. If the owner asks about an issue, answer from the event lines, or read only the part of the journal they asked about.
- Don't investigate or explain failures. The next run retries them; the owner can run `/implement-issue <N>` to dig in.

## Never

- Never run `/implement-issue` yourself here, never retry an issue the script skipped, and never edit a journal.
- Never merge a PR, push to `main`, or add `ready-for-dev` or `skip-issue-check`.
