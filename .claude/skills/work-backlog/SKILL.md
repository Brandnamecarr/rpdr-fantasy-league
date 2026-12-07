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

Relay each event in one line, as it arrives:
- `▶` an issue started.
- `✔` a PR opened. Include the link.
- `⏸` the issue needs the owner, or is waiting for web's pipeline. Read the journal path in the line, and add the question from `## Open question` in one line. The owner answers under `## Owner decision` in that file, and the next `/work-backlog` run picks it up.
- `✖` the issue failed. Read the last few `## Logs` lines of its journal (`AI/issue-files/<repo>-<N>.md`) and add one line of cause.
- `⌛` the issue timed out.
- `·` (dry run or skip) relay as a short list.

At the end the script prints a summary table and saves it to `AI/runs/<timestamp>.md`. Show the table, and list any issue that needs the owner with its journal path.

## Stop

When the owner says stop:
1. Create the stop file: `node -e "const p=require('./.claude/implement-issue/scripts/lib.cjs').aiPaths('x',0).runs; require('fs').mkdirSync(p,{recursive:true}); require('fs').writeFileSync(p+'/STOP','')"`. That is `AI/runs/STOP`.
2. The loop finishes the issue in progress, starts no new one, writes the summary and exits. The stop file is removed on the next start.
3. If the owner wants the current issue killed too, stop the Monitor task. The issue's journal is then `running`, and the next run retries it.

## Never

- Never run `/implement-issue` yourself here, never retry an issue the script skipped, and never edit a journal.
- Never merge a PR, push to `main`, or add `ready-for-dev` or `skip-issue-check`.
