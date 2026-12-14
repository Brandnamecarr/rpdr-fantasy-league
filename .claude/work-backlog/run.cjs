#!/usr/bin/env node
// /work-backlog: take every eligible ready-for-dev issue to a PR, one at a time, then exit.
//   node .claude/work-backlog/run.cjs [--dry-run] [--assume-live league,web]
// Each issue runs as its own headless `claude -p "/implement-issue <N>"` in the issue's repo, with a
// time limit and a budget cap. The journals in AI/issue-files decide what is eligible; see
// specs/2026-12-04-work-backlog-design.md (owner's workspace). Prints one line per event:
//   ▶ started   … progress (a new journal log line)   ✔ PR opened   ⏸ needs the owner / waiting
//   ✖ failed   ⌛ timed out   · dry run / skip
// Ctrl+C or AI/runs/STOP: kill the issue in progress and end the run.
// On macOS it holds `caffeinate -i` for its own lifetime, so idle sleep can't freeze a run (time asleep
// still counts against the per-issue time limit).
'use strict';
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const J = require('../implement-issue/scripts/journal.cjs');
const { classify, pickNext, outcome, eventLine, summaryMarkdown, key } = require('./lib.cjs');

const pad = (n) => String(n).padStart(2, '0');
const fileStamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
const minutesBetween = (a, b) => Math.max(0, Math.round((b - a) / 60000));

// The question line of a needs-owner stop, for the event line.
function questionOf(journal) {
  const q = (journal && journal.sections['Open question']) || '';
  const m = q.match(/\*\*Question:\*\*\s*(.+)/);
  return (m ? m[1] : q.split('\n').find((l) => l.trim()) || 'see the journal').trim();
}
// The journal's log lines, without their timestamps.
function logLines(journal) {
  return ((journal && journal.sections.Logs) || '').split('\n').filter((l) => l.trim())
    .map((l) => l.replace(/^- \d{4}-\d\d-\d\d \d\d:\d\d /, ''));
}
function lastLog(journal) {
  const logs = logLines(journal);
  return logs.length ? logs[logs.length - 1] : 'no log lines';
}

async function runLoop(deps, { config, dryRun = false }) {
  const startedAt = deps.now();
  const attempted = new Set();
  const watchOnly = new Set();
  const rows = [];
  const live = {};
  // isLive returns {live, reason} (or a bare boolean, in tests).
  for (const repo of config.repos) {
    const r = await deps.isLive(repo);
    live[repo.short] = typeof r === 'object' && r ? r : { live: Boolean(r), reason: 'no /implement-issue on main yet' };
  }

  for (;;) {
    if (deps.shouldStop()) break;
    const listed = [];
    for (const repo of config.repos) {
      for (const issue of await deps.listIssues(repo)) {
        if (!live[repo.short].live) {
          const k = key(repo.short, issue.number);
          if (!watchOnly.has(k)) {
            watchOnly.add(k);
            rows.push({ ref: `${repo.short}#${issue.number}`, result: `ready, but ${repo.short} has no /implement-issue`, minutes: 0, journalPath: '-' });
            deps.print(eventLine('skip', { ref: `${repo.short}#${issue.number}`, reason: `${repo.short}: ${live[repo.short].reason}` }));
          }
          continue;
        }
        listed.push({ short: repo.short, issue, repo });
      }
    }
    const journals = new Map();
    const openPrs = new Map();
    for (const { short, issue, repo } of listed) {
      const k = key(short, issue.number);
      journals.set(k, deps.readJournal(deps.journalPath(short, issue.number)));
      openPrs.set(k, await deps.openPrClosing(repo, issue.number));
    }
    const state = { listed, journals, openPrs, attempted, webLive: Boolean(live.web && live.web.live) };

    if (dryRun) {
      for (const c of classify(state)) {
        const ref = `${c.short}#${c.issue.number}`;
        deps.print(c.eligible ? eventLine('would', { ref, title: c.issue.title }) : eventLine('skip', { ref, reason: c.reason }));
      }
      return { rows };
    }

    const next = pickNext(state);
    if (!next) break;
    const repo = config.repos.find((r) => r.short === next.short);
    const n = next.issue.number;
    const ref = `${next.short}#${n}`;
    const jPath = deps.journalPath(next.short, n);
    attempted.add(key(next.short, n));

    // The journal keeps its Status: a needs-owner journal must reach the pipeline as needs-owner.
    let j = deps.readJournal(jPath) || J.newJournal({ short: next.short, n, title: next.issue.title }, deps.now());
    deps.writeJournal(jPath, J.appendLine(j, 'Logs', 'orchestrator', 'run started', deps.now()));
    deps.print(eventLine('start', { ref, title: next.issue.title }));

    // Progress: print each new pipeline log line (not the orchestrator's own). poll returns true
    // once the owner asks to stop, so spawnIssue kills the issue at once.
    let seen = logLines(deps.readJournal(jPath)).length;
    const printProgress = () => {
      const all = logLines(deps.readJournal(jPath));
      for (const l of all.slice(seen)) if (!l.startsWith('orchestrator:')) deps.print(eventLine('progress', { ref, reason: l }));
      seen = Math.max(seen, all.length);
    };
    const poll = () => {
      try { printProgress(); } catch { /* journal unreadable for a moment: next poll */ }
      return Boolean(deps.shouldStop());
    };

    const t0 = deps.now();
    const res = await deps.spawnIssue(repo, n, {
      timeoutMs: config.issueTimeoutMinutes * 60000,
      budget: config.maxBudgetUsdPerIssue,
      logFile: `${deps.runsDir}/${next.short}-${n}-${fileStamp(t0)}.jsonl`,
      poll,
    });
    try { printProgress(); } catch { /* the outcome line still follows */ }
    const minutes = minutesBetween(t0, deps.now());
    j = deps.readJournal(jPath);
    const pr = await deps.openPrClosing(repo, n);
    let o = outcome({ journal: j, hasOpenPr: Boolean(pr), timedOut: Boolean(res.timedOut) });
    let reason = null;
    if (res.stoppedByOwner) { o = { kind: 'failed', statusToWrite: 'failed' }; reason = 'stopped by owner'; }
    if (o.statusToWrite && j) {
      const fields = { Status: o.statusToWrite, Updated: J.stamp(deps.now()) };
      if (o.kind === 'pr' && pr) fields.PR = pr.url;
      const why = reason || (o.kind === 'timeout' ? `timed out after ${minutes}m` : o.kind === 'pr' ? `PR found: ${pr.url}` : `run ended (exit ${res.exitCode}) without recording an outcome`);
      j = J.appendLine(J.setHeader(j, fields), 'Logs', 'orchestrator', why, deps.now());
      deps.writeJournal(jPath, j);
    }
    const url = (pr && pr.url) || (j && j.header.PR) || '-';
    let line;
    let result;
    if (o.kind === 'pr') { line = eventLine('pr', { ref, url, minutes }); result = `PR opened: ${url}`; }
    else if (o.kind === 'partial') { line = eventLine('partial', { ref, url, minutes, journalPath: jPath }); result = `league PR opened: ${url}; web side left`; }
    else if (o.kind === 'needs') { const q = questionOf(j); line = eventLine('needs', { ref, reason: q, journalPath: jPath }); result = `needs owner: ${q}`; }
    else if (o.kind === 'waiting') { line = eventLine('waiting', { ref, journalPath: jPath }); result = 'waiting for web pipeline'; }
    else if (o.kind === 'timeout') { line = eventLine('timeout', { ref, minutes }); result = `timed out after ${minutes}m`; }
    else { const why = reason || (res.exitCode ? `exit ${res.exitCode}; last log: ${lastLog(j)}` : lastLog(j)); line = eventLine('failed', { ref, reason: why }); result = `failed: ${why}`; }
    deps.print(line);
    rows.push({ ref, result, minutes, journalPath: jPath });
  }

  const summary = summaryMarkdown(rows, startedAt);
  deps.writeFile(`${deps.runsDir}/${fileStamp(startedAt)}.md`, summary);
  deps.print(summary);
  return { rows };
}

// Kill a run and everything it started (npm, node, tsc...). On Windows only taskkill /T reaches
// the grandchildren of the cmd shim.
function killTree(child, { platform = process.platform, execFileSync = childProcess.execFileSync } = {}) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  }
}

// Stop when Ctrl+C was pressed or AI/runs/STOP exists (the skill creates it: a Monitor-started
// process on Windows can't be sent Ctrl+C). Checked between issues and on every poll during one.
function stopRequested(stopState, stopFile, exists = fs.existsSync) {
  return Boolean(stopState.stop) || exists(stopFile);
}

function spawnArgs(n, budget) {
  return ['-p', `/implement-issue ${n}`, '--output-format', 'stream-json', '--verbose', '--max-budget-usd', String(budget)];
}

// The real world: gh, git, claude and the AI/ folder.
function realDeps(config, { assumeLive = [], stopState }) {
  const lib = require('../implement-issue/scripts/lib.cjs');
  const ai = lib.aiPaths('x', 0, { aiRoot: config.aiRoot }).root;
  let current = null;
  stopState.killCurrent = () => { if (current) { current.stoppedByOwner = true; killTree(current.child); } };
  const stopFile = path.join(ai, 'runs', 'STOP');
  try { fs.unlinkSync(stopFile); } catch { /* no stale stop file */ }
  return {
    runsDir: path.join(ai, 'runs'),
    journalPath: (short, n) => lib.aiPaths(short, n, { aiRoot: config.aiRoot }).journal,
    readJournal: J.read,
    writeJournal: J.write,
    writeFile: (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); },
    print: (l) => process.stdout.write(`${l}\n`),
    now: () => new Date(),
    shouldStop: () => stopRequested(stopState, stopFile),
    listIssues: async (repo) => lib.ghJson(['issue', 'list', '-R', `${config.owner}/${repo.repo}`, '--label', 'ready-for-dev',
      '--state', 'open', '--limit', '200', '--json', 'number,title,labels,createdAt']) || [],
    openPrClosing: async (repo, n) => {
      const full = `${config.owner}/${repo.repo}`;
      const prs = lib.ghJson(['pr', 'list', '-R', full, '--state', 'open', '--limit', '200', '--json', 'url,body']) || [];
      return prs.find((p) => lib.prClosesIssue(p.body, n, full, full)) || null;
    },
    isLive: async (repo) => {
      if (assumeLive.includes(repo.short)) return { live: true, reason: null };
      let onMain = false;
      try {
        lib.git(['fetch', '-q', 'origin', 'main'], repo.path);
        onMain = Boolean(lib.git(['ls-tree', '--name-only', 'origin/main', '.claude/skills/implement-issue/SKILL.md'], repo.path));
      } catch { /* missing repo or offline */ }
      const inCheckout = fs.existsSync(path.join(repo.path, '.claude', 'skills', 'implement-issue', 'SKILL.md'));
      return repoLive({ onMain, inCheckout });
    },
    spawnIssue: (repo, n, { timeoutMs, budget, logFile, poll, pollMs = 15000 }) => new Promise((resolve) => {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const log = fs.createWriteStream(logFile);
      const win = process.platform === 'win32';
      // On Windows `claude` is an npm .cmd shim, which needs a shell. The arguments are fixed strings
      // built here (no user text), quoted for cmd.exe. detached: its own process group, so the
      // owner's first Ctrl+C stops the loop without killing the issue in progress.
      const args = spawnArgs(n, budget);
      const child = win
        ? childProcess.spawn('claude', args.map((a) => (/\s/.test(a) ? `"${a}"` : a)), { cwd: repo.path, shell: true, windowsHide: true, detached: true })
        : childProcess.spawn('claude', args, { cwd: repo.path, detached: true });
      current = { child, stoppedByOwner: false };
      const ticker = poll ? setInterval(() => { if (poll()) stopState.killCurrent(); }, pollMs) : null;
      superviseChild(child, { log, timeoutMs, kill: () => killTree(child) }).then((res) => {
        clearInterval(ticker);
        const stoppedByOwner = Boolean(current && current.stoppedByOwner);
        current = null;
        resolve({ ...res, stoppedByOwner });
      });
    }),
  };
}

// Pipes a run's output into log and resolves once, with {exitCode, timedOut}, when the child has
// closed (all output read). Output that arrives after 'exit' is still logged. On timeout it kills
// the child; if the kill fails and the child never closes, it resolves anyway after graceMs, so
// one stuck run can't hang the backlog.
function superviseChild(child, { log, timeoutMs, graceMs = 60000, kill }) {
  return new Promise((resolve) => {
    let finished = false;
    let timedOut = false;
    let exitCode = null;
    let grace = null;
    log.on('error', () => { /* a log write problem must not kill the loop */ });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      try { log.end(); } catch { /* already ended */ }
      resolve({ exitCode: code, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      grace = setTimeout(() => done(null), graceMs);
    }, timeoutMs);
    child.on('error', (e) => { if (!finished) log.write(`spawn error: ${e.message}\n`); done(127); });
    child.on('exit', (code) => { exitCode = code; });
    child.on('close', (code) => done(exitCode ?? code));
  });
}

// Ctrl+C kills the issue in progress and ends the run (the loop still writes the summary). SIGTERM,
// SIGBREAK (Ctrl+Break or a closed console on Windows) and process exit kill it too: the child is
// detached and would otherwise keep running with no time limit.
function installSignalHandlers(proc, stopState) {
  proc.on('SIGINT', () => {
    stopState.stop = true;
    proc.stdout.write('Stopping: killing the issue in progress.\n');
    stopState.killCurrent();
  });
  for (const sig of ['SIGTERM', 'SIGBREAK']) {
    proc.on(sig, () => { stopState.stop = true; stopState.killCurrent(); if (proc.exit) proc.exit(1); });
  }
  proc.on('exit', () => { stopState.stop = true; stopState.killCurrent(); });
}

// A repo can run issues only when /implement-issue is on origin/main and in the owner's checkout
// (claude -p runs in that checkout, on whatever branch it has).
function repoLive({ onMain, inCheckout }) {
  if (!onMain) return { live: false, reason: 'no /implement-issue on origin/main' };
  if (!inCheckout) return { live: false, reason: 'the local checkout has no /implement-issue (pull main or switch branch)' };
  return { live: true, reason: null };
}

// macOS only: block idle sleep until process `pid` exits (`-w`), so a crash can't leave it running.
// Returns the caffeinate child, or null when there is nothing to do or it can't start.
function keepAwake(pid, { platform = process.platform, spawn = childProcess.spawn } = {}) {
  if (platform !== 'darwin') return null;
  try {
    const child = spawn('caffeinate', ['-i', '-w', String(pid)], { stdio: 'ignore' });
    child.on('error', () => {}); // no caffeinate: run anyway, just without the sleep guard
    child.unref();
    return child;
  } catch { return null; }
}

module.exports = { runLoop, killTree, spawnArgs, questionOf, stopRequested, superviseChild, installSignalHandlers, repoLive, keepAwake };

if (require.main === module) {
  const { parseArgs, mainRoot } = require('../implement-issue/scripts/lib.cjs');
  const args = parseArgs(process.argv.slice(2));
  // Repo paths are relative to the owner's main checkout, even when this runs from a worktree.
  let here = path.resolve(__dirname, '..', '..');
  try { here = mainRoot(here); } catch { /* not a git checkout */ }
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  config.repos = config.repos.map((r) => ({ ...r, path: path.resolve(here, r.path) }));
  const stopState = { stop: false, killCurrent: () => {} };
  installSignalHandlers(process, stopState);
  const assumeLive = typeof args['assume-live'] === 'string' ? args['assume-live'].split(',') : [];
  if (!args['dry-run']) keepAwake(process.pid);
  runLoop(realDeps(config, { assumeLive, stopState }), { config, dryRun: Boolean(args['dry-run']) })
    .then(() => process.exit(0))
    .catch((e) => { process.stderr.write(`work-backlog: ${e.stack || e.message}\n`); process.exit(1); });
}
