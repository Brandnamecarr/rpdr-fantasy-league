'use strict';
const test = require('node:test');
const assert = require('node:assert');
const J = require('../../implement-issue/scripts/journal.cjs');
const { runLoop, killTree, spawnArgs } = require('../run.cjs');

const LEAGUE = { repo: 'rpdr-fantasy-league', short: 'league', path: 'C:/x/my repo/league' };
const WEB = { repo: 'rpdr-fantasy-web', short: 'web', path: 'C:/x/my repo/web' };
const CONFIG = { owner: 'o', issueTimeoutMinutes: 45, maxBudgetUsdPerIssue: 25, repos: [LEAGUE, WEB] };
const issue = (n, day = n) => ({ number: n, title: `Issue ${n}`, labels: [{ name: 'ready-for-dev' }], createdAt: `2026-11-${String(day).padStart(2, '0')}T00:00:00Z` });

// Fake world: lists per call, journals in memory, PRs opened by the fake pipeline.
function world({ lists, live = { league: true, web: true }, onSpawn }) {
  const journals = new Map();
  const prs = new Map();
  const files = new Map();
  const lines = [];
  const spawns = [];
  let call = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const deps = {
    listIssues: async (repo) => {
      const l = lists[Math.min(call, lists.length - 1)];
      if (repo.short === 'web') call++;
      return (l[repo.short] || []).map((n) => (typeof n === 'number' ? issue(n) : n));
    },
    openPrClosing: async (repo, n) => prs.get(`${repo.short}-${n}`) || null,
    isLive: async (repo) => live[repo.short],
    journalPath: (short, n) => `AI/issue-files/${short}-${n}.md`,
    runsDir: 'AI/runs',
    readJournal: (p) => (journals.has(p) ? J.parseJournal(journals.get(p)) : null),
    writeJournal: (p, j) => journals.set(p, J.formatJournal(j)),
    writeFile: (p, text) => files.set(p, text),
    print: (l) => lines.push(l),
    now: () => new Date(2026, 11, 4, 18, 0),
    shouldStop: () => false,
    spawnIssue: async (repo, n, opts) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      spawns.push({ repo: repo.short, n, path: repo.path, opts });
      await new Promise((r) => setImmediate(r));
      const res = onSpawn ? onSpawn({ repo, n, journals, prs, deps, opts }) : { exitCode: 0, timedOut: false };
      inFlight--;
      return res;
    },
  };
  return { deps, journals, prs, files, lines, spawns, maxInFlight: () => maxInFlight };
}

const setStatus = (w, short, n, status, extra = {}) => {
  const p = `AI/issue-files/${short}-${n}.md`;
  w.writeJournal(p, J.setHeader(w.readJournal(p), { Status: status, ...extra }));
};

test('runs eligible issues one at a time and re-lists after each', async () => {
  const w = world({
    lists: [{ league: [1, 2] }, { league: [2] }, { league: [] }],
    onSpawn: ({ repo, n, prs, deps }) => { prs.set(`${repo.short}-${n}`, { url: `pr${n}` }); setStatus(deps, repo.short, n, 'PR opened', { PR: `pr${n}` }); return { exitCode: 0 }; },
  });
  const { rows } = await runLoop(w.deps, { config: CONFIG });
  assert.deepStrictEqual(w.spawns.map((s) => s.n), [1, 2]);
  assert.strictEqual(w.maxInFlight(), 1);
  assert.deepStrictEqual(rows.map((r) => r.ref), ['league#1', 'league#2']);
  assert.ok(w.lines.includes('✔ league#1 → pr1 (0m)'), w.lines.join('\n'));
  assert.match(w.journals.get('AI/issue-files/league-1.md'), /orchestrator: run started/);
});

test('an issue missing from the re-list is never started', async () => {
  const w = world({ lists: [{ league: [1, 2] }, { league: [] }], onSpawn: () => ({ exitCode: 1 }) });
  await runLoop(w.deps, { config: CONFIG });
  assert.deepStrictEqual(w.spawns.map((s) => s.n), [1]);
});

test('a failed issue is not retried in the same run', async () => {
  const w = world({ lists: [{ league: [1] }], onSpawn: () => ({ exitCode: 1 }) });
  const { rows } = await runLoop(w.deps, { config: CONFIG });
  assert.strictEqual(w.spawns.length, 1);
  assert.strictEqual(J.parseJournal(w.journals.get('AI/issue-files/league-1.md')).header.Status, 'failed');
  assert.ok(w.lines.some((l) => l.startsWith('✖ league#1 failed:')), w.lines.join('\n'));
  assert.match(rows[0].result, /failed/);
});

test('timeout writes timed out', async () => {
  const w = world({ lists: [{ league: [1] }], onSpawn: () => ({ exitCode: null, timedOut: true }) });
  await runLoop(w.deps, { config: CONFIG });
  assert.strictEqual(J.parseJournal(w.journals.get('AI/issue-files/league-1.md')).header.Status, 'timed out');
  assert.ok(w.lines.some((l) => l.startsWith('⌛ league#1 timed out after 45m') || l.startsWith('⌛ league#1 timed out after')), w.lines.join('\n'));
});

test('needs owner prints the question and journal path', async () => {
  const w = world({
    lists: [{ league: [1] }],
    onSpawn: ({ deps }) => {
      const p = 'AI/issue-files/league-1.md';
      const j = J.setHeader(deps.readJournal(p), { Status: 'needs owner', 'Stopped-at': 'design' });
      j.sections['Open question'] = '**Stopped at:** design\n\n**Question:** Include eliminated queens?';
      deps.writeJournal(p, j);
      return { exitCode: 0 };
    },
  });
  await runLoop(w.deps, { config: CONFIG });
  assert.ok(w.lines.includes('⏸ league#1 needs you: Include eliminated queens? (AI/issue-files/league-1.md)'), w.lines.join('\n'));
});

test('web repo not live is watch-only', async () => {
  const w = world({ lists: [{ league: [], web: [7] }], live: { league: true, web: false } });
  const { rows } = await runLoop(w.deps, { config: CONFIG });
  assert.strictEqual(w.spawns.length, 0);
  assert.deepStrictEqual(rows, [{ ref: 'web#7', result: 'ready, but web has no /implement-issue', minutes: 0, journalPath: '-' }]);
});

test('dry run spawns nothing and writes nothing', async () => {
  const w = world({ lists: [{ league: [1, 2], web: [3] }] });
  w.journals.set('AI/issue-files/league-2.md', J.formatJournal(J.setHeader(J.newJournal({ short: 'league', n: 2, title: 't' }), { Status: 'needs owner' })));
  const before = new Map(w.journals);
  await runLoop(w.deps, { config: CONFIG, dryRun: true });
  assert.strictEqual(w.spawns.length, 0);
  assert.deepStrictEqual(w.journals, before);
  assert.strictEqual(w.files.size, 0);
  assert.ok(w.lines.includes('· league#1 would run: Issue 1'), w.lines.join('\n'));
  assert.ok(w.lines.includes('· league#2 skipped: waiting for owner'), w.lines.join('\n'));
  assert.ok(w.lines.includes('· web#3 would run: Issue 3'), w.lines.join('\n'));
});

test('spawnIssue is called with the path unsplit and the configured limits', async () => {
  const w = world({ lists: [{ league: [1] }], onSpawn: () => ({ exitCode: 1 }) });
  await runLoop(w.deps, { config: CONFIG });
  assert.strictEqual(w.spawns[0].path, 'C:/x/my repo/league');
  assert.strictEqual(w.spawns[0].opts.timeoutMs, 45 * 60000);
  assert.strictEqual(w.spawns[0].opts.budget, 25);
  assert.match(w.spawns[0].opts.logFile, /^AI\/runs\/league-1-\d{8}-\d{4}\.jsonl$/);
});

test('summary file is written', async () => {
  const w = world({ lists: [{ league: [1] }], onSpawn: () => ({ exitCode: 1 }) });
  await runLoop(w.deps, { config: CONFIG });
  const [[p, text]] = [...w.files];
  assert.match(p, /^AI\/runs\/20261204-1800\.md$/);
  assert.match(text, /\| league#1 \| failed/);
});

test('stopped by owner marks the issue failed with a log line', async () => {
  const w = world({ lists: [{ league: [1] }], onSpawn: () => ({ exitCode: null, stoppedByOwner: true }) });
  await runLoop(w.deps, { config: CONFIG });
  const text = w.journals.get('AI/issue-files/league-1.md');
  assert.strictEqual(J.parseJournal(text).header.Status, 'failed');
  assert.match(text, /orchestrator: stopped by owner/);
});

test('while an issue runs, poll prints new journal log lines as progress', async () => {
  const w = world({
    lists: [{ league: [1] }, { league: [] }],
    onSpawn: ({ deps, opts }) => {
      const p = 'AI/issue-files/league-1.md';
      deps.writeJournal(p, J.appendLine(deps.readJournal(p), 'Logs', 'designer', 'design written'));
      assert.strictEqual(opts.poll(), false);
      deps.writeJournal(p, J.appendLine(deps.readJournal(p), 'Logs', 'implementer', 'step 1 done'));
      deps.writeJournal(p, J.appendLine(deps.readJournal(p), 'Logs', 'orchestrator', 'noise'));
      opts.poll();
      opts.poll(); // nothing new: prints nothing
      return { exitCode: 1 };
    },
  });
  await runLoop(w.deps, { config: CONFIG });
  const progress = w.lines.filter((l) => l.startsWith('…'));
  assert.deepStrictEqual(progress, ['… league#1 designer: design written', '… league#1 implementer: step 1 done']);
});

test('poll returns true once a stop is requested, so the issue is killed at once', async () => {
  let stop = false;
  let polled;
  const w = world({
    lists: [{ league: [1, 2] }],
    onSpawn: ({ opts }) => { stop = true; polled = opts.poll(); return { exitCode: null, stoppedByOwner: true }; },
  });
  w.deps.shouldStop = () => stop;
  const { rows } = await runLoop(w.deps, { config: CONFIG });
  assert.strictEqual(polled, true);
  assert.strictEqual(w.spawns.length, 1);
  assert.match(rows[0].result, /stopped by owner/);
});

test('killTree uses taskkill /T /F on win32', () => {
  const calls = [];
  killTree({ pid: 42, kill: () => calls.push('kill') }, { platform: 'win32', execFileSync: (...a) => calls.push(a) });
  assert.deepStrictEqual(calls, [['taskkill', ['/PID', '42', '/T', '/F'], { stdio: 'ignore' }]]);
});

test('spawnArgs builds the headless command', () => {
  assert.deepStrictEqual(spawnArgs(130, 25), ['-p', '/implement-issue 130', '--output-format', 'stream-json', '--verbose', '--max-budget-usd', '25']);
});

test('stopRequested: the flag or a STOP file in AI/runs', () => {
  const { stopRequested } = require('../run.cjs');
  assert.strictEqual(stopRequested({ stop: false }, 'AI/runs/STOP', () => false), false);
  assert.strictEqual(stopRequested({ stop: true }, 'AI/runs/STOP', () => false), true);
  assert.strictEqual(stopRequested({ stop: false }, 'AI/runs/STOP', (p) => p === 'AI/runs/STOP'), true);
});

test('keepAwake runs caffeinate -i -w <pid> on macOS only', () => {
  const { keepAwake } = require('../run.cjs');
  const calls = [];
  const spawn = (cmd, args) => { calls.push([cmd, args]); return { on() {}, unref() {} }; };
  assert.strictEqual(keepAwake(42, { platform: 'linux', spawn }), null);
  assert.strictEqual(keepAwake(42, { platform: 'win32', spawn }), null);
  assert.ok(keepAwake(42, { platform: 'darwin', spawn }));
  assert.deepStrictEqual(calls, [['caffeinate', ['-i', '-w', '42']]]);
  assert.strictEqual(keepAwake(42, { platform: 'darwin', spawn: () => { throw new Error('ENOENT'); } }), null);
});
