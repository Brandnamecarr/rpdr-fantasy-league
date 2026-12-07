'use strict';
const test = require('node:test');
const assert = require('node:assert');
const J = require('../../implement-issue/scripts/journal.cjs');
const { eligibility, orderIssues, outcome, eventLine, summaryMarkdown, pickNext } = require('../lib.cjs');

const issue = (n, extra = {}) => ({ number: n, title: `Issue ${n}`, labels: [{ name: 'ready-for-dev' }], createdAt: `2026-11-0${n % 9 + 1}T00:00:00Z`, ...extra });
const journal = (status, decision) => {
  let j = J.setHeader(J.newJournal({ short: 'league', n: 1, title: 't' }), { Status: status });
  if (decision) j.sections['Owner decision'] = `${J.PLACEHOLDER}\n${decision}`;
  return j;
};
const base = { short: 'league', issue: issue(1), journal: null, hasOpenPr: false, attempted: new Set(), webLive: true };
const elig = (over) => eligibility({ ...base, ...over });

test('epic is never eligible', () => {
  assert.deepStrictEqual(elig({ issue: issue(1, { labels: [{ name: 'ready-for-dev' }, { name: 'type: epic' }] }) }), { eligible: false, reason: 'epic' });
});
test('an open PR makes it ineligible', () => {
  assert.deepStrictEqual(elig({ hasOpenPr: true, journal: journal('PR opened') }), { eligible: false, reason: 'PR open' });
});
test('an open league PR with the web side left stays eligible', () => {
  assert.strictEqual(elig({ hasOpenPr: true, journal: journal('PR opened (league only)') }).eligible, true);
});
test('an issue already tried this run is skipped', () => {
  assert.deepStrictEqual(elig({ attempted: new Set(['league-1']) }), { eligible: false, reason: 'already tried this run' });
});
test('no journal yet is eligible', () => {
  assert.strictEqual(elig({}).eligible, true);
});
test('running, failed and timed out are retried', () => {
  for (const s of ['running', 'failed', 'timed out']) assert.strictEqual(elig({ journal: journal(s) }).eligible, true, s);
});
test('needs owner waits until the owner writes a decision', () => {
  assert.deepStrictEqual(elig({ journal: journal('needs owner') }), { eligible: false, reason: 'waiting for owner' });
  assert.strictEqual(elig({ journal: journal('needs owner', 'Go with option 2.') }).eligible, true);
});
test('waiting: web pipeline waits for web', () => {
  assert.deepStrictEqual(elig({ journal: journal('waiting: web pipeline'), webLive: false }), { eligible: false, reason: 'waiting for web pipeline' });
  assert.strictEqual(elig({ journal: journal('waiting: web pipeline'), webLive: true }).eligible, true);
});
test('PR opened but no open PR means the PR was closed', () => {
  assert.deepStrictEqual(elig({ journal: journal('PR opened') }), { eligible: false, reason: 'last PR closed; reset Status to retry' });
});

test('orderIssues: league first, then oldest first', () => {
  const items = [
    { short: 'web', issue: issue(1, { createdAt: '2026-01-01T00:00:00Z' }) },
    { short: 'league', issue: issue(2, { createdAt: '2026-03-01T00:00:00Z' }) },
    { short: 'league', issue: issue(3, { createdAt: '2026-02-01T00:00:00Z' }) },
  ];
  assert.deepStrictEqual(orderIssues(items).map((x) => `${x.short}-${x.issue.number}`), ['league-3', 'league-2', 'web-1']);
});

test('outcome', () => {
  assert.deepStrictEqual(outcome({ journal: journal('PR opened'), hasOpenPr: true, exitCode: 0, timedOut: false }), { kind: 'pr', statusToWrite: null });
  assert.strictEqual(outcome({ journal: journal('needs owner'), hasOpenPr: false, exitCode: 0 }).kind, 'needs');
  assert.deepStrictEqual(outcome({ journal: journal('running'), hasOpenPr: false, exitCode: 1 }), { kind: 'failed', statusToWrite: 'failed' });
  assert.deepStrictEqual(outcome({ journal: journal('running'), hasOpenPr: false, exitCode: 0, timedOut: true }), { kind: 'timeout', statusToWrite: 'timed out' });
  assert.strictEqual(outcome({ journal: journal('waiting: web pipeline'), hasOpenPr: false, exitCode: 0 }).kind, 'waiting');
  assert.strictEqual(outcome({ journal: journal('PR opened (league only)'), hasOpenPr: true, exitCode: 0 }).kind, 'partial');
  assert.deepStrictEqual(outcome({ journal: null, hasOpenPr: false, exitCode: 0 }), { kind: 'failed', statusToWrite: 'failed' });
  assert.deepStrictEqual(outcome({ journal: journal('running'), hasOpenPr: true, exitCode: 0 }), { kind: 'pr', statusToWrite: 'PR opened' });
});

test('eventLine', () => {
  assert.strictEqual(eventLine('start', { ref: 'league#130', title: 'Do X' }), '▶ league#130 started: Do X');
  assert.strictEqual(eventLine('pr', { ref: 'league#130', url: 'u', minutes: 23 }), '✔ league#130 → u (23m)');
  assert.strictEqual(eventLine('timeout', { ref: 'league#130', minutes: 45 }), '⌛ league#130 timed out after 45m');
  assert.strictEqual(eventLine('needs', { ref: 'league#130', reason: 'Q?', journalPath: 'AI/issue-files/league-130.md' }), '⏸ league#130 needs you: Q? (AI/issue-files/league-130.md)');
  assert.strictEqual(eventLine('failed', { ref: 'web#3', reason: 'exit 1' }), '✖ web#3 failed: exit 1');
});

test('summaryMarkdown is a table with one row per issue', () => {
  const md = summaryMarkdown([{ ref: 'league#130', result: 'PR opened: u', minutes: 23, journalPath: 'AI/issue-files/league-130.md' }], new Date(2026, 11, 4, 18, 0));
  assert.match(md, /^# \/work-backlog run 2026-12-04 18:00/);
  assert.match(md, /\| Issue \| Result \| Time \| Journal \|/);
  assert.match(md, /\| league#130 \| PR opened: u \| 23m \| AI\/issue-files\/league-130\.md \|/);
  assert.match(summaryMarkdown([], new Date()), /No eligible issues\./);
});

test('an issue missing from the re-list is never started', () => {
  const journals = new Map([['league-2', null]]);
  assert.strictEqual(pickNext({ listed: [], journals, openPrs: new Map(), attempted: new Set(), webLive: true }), null);
});

test('pickNext returns the first eligible issue in order', () => {
  const listed = [
    { short: 'league', issue: issue(5, { createdAt: '2026-01-02T00:00:00Z' }) },
    { short: 'league', issue: issue(4, { createdAt: '2026-01-01T00:00:00Z' }) },
  ];
  const journals = new Map([['league-4', journal('needs owner')], ['league-5', null]]);
  const next = pickNext({ listed, journals, openPrs: new Map(), attempted: new Set(), webLive: true });
  assert.strictEqual(next.issue.number, 5);
  assert.strictEqual(next.short, 'league');
  assert.strictEqual(next.journal, null);
});
