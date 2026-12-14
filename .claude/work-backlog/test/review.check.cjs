'use strict';
// Cases from the whole-branch review of /work-backlog.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter, once } = require('events');
const { PassThrough, Writable } = require('stream');
const J = require('../../implement-issue/scripts/journal.cjs');
const { eligibility } = require('../lib.cjs');
const { superviseChild, installSignalHandlers, repoLive } = require('../run.cjs');

const issue = { number: 1, title: 't', labels: [{ name: 'ready-for-dev' }], createdAt: '2026-11-01T00:00:00Z' };
const sibling = (status, decision) => {
  const j = J.setHeader(J.newJournal({ short: 'league', n: 1, title: 't' }), { Status: status, 'Stopped-at': 'sibling' });
  if (decision) j.sections['Owner decision'] = `${J.PLACEHOLDER}\n${decision}`;
  return j;
};
const elig = (journal) => eligibility({ short: 'league', issue, journal, hasOpenPr: true, attempted: new Set(), webLive: true });

test('an open league PR with a sibling-side stop follows the normal rules', () => {
  assert.deepStrictEqual(elig(sibling('needs owner')), { eligible: false, reason: 'waiting for owner' });
  assert.strictEqual(elig(sibling('needs owner', 'Drop the web change.')).eligible, true);
  assert.strictEqual(elig(sibling('timed out')).eligible, true);
  assert.strictEqual(elig(sibling('failed')).eligible, true);
});

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 7;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}
function sink() {
  const chunks = [];
  const w = new Writable({ write(c, e, cb) { chunks.push(String(c)); cb(); } });
  return { w, text: () => chunks.join('') };
}

test('output after exit is still logged and nothing throws', async () => {
  const child = fakeChild();
  const log = sink();
  const p = superviseChild(child, { log: log.w, timeoutMs: 1000, kill: () => {} });
  child.emit('exit', 0);
  child.stdout.write('late line\n');
  child.stdout.end(); child.stderr.end();
  child.emit('close', 0);
  const res = await p;
  assert.strictEqual(res.exitCode, 0);
  assert.strictEqual(res.timedOut, false);
  await new Promise((r) => setImmediate(r));
  assert.match(log.text(), /late line/);
});

test('error then close resolves once', async () => {
  const child = fakeChild();
  const log = sink();
  let resolved = 0;
  const p = superviseChild(child, { log: log.w, timeoutMs: 1000, kill: () => {} }).then((r) => { resolved++; return r; });
  child.emit('error', new Error('ENOENT'));
  child.emit('close', 1);
  const res = await p;
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(resolved, 1);
  assert.strictEqual(res.exitCode, 127);
});

test('a kill that never ends the child still resolves after the grace period', async () => {
  const child = fakeChild();
  const log = sink();
  let kills = 0;
  const res = await superviseChild(child, { log: log.w, timeoutMs: 5, graceMs: 20, kill: () => { kills++; } });
  assert.strictEqual(res.timedOut, true);
  assert.strictEqual(kills, 1);
});

test('SIGTERM, SIGBREAK and exit kill the running issue', () => {
  for (const sig of ['SIGTERM', 'SIGBREAK', 'exit']) {
    const proc = new EventEmitter();
    proc.stdout = { write() {} };
    let killed = 0;
    const stopState = { stop: false, killCurrent: () => { killed++; } };
    installSignalHandlers(proc, stopState);
    proc.emit(sig);
    assert.strictEqual(killed, 1, sig);
    assert.strictEqual(stopState.stop, true, sig);
  }
});

test('SIGINT stops the run and kills the issue in progress at once', () => {
  const proc = new EventEmitter();
  proc.stdout = { write() {} };
  let killed = 0;
  const stopState = { stop: false, killCurrent: () => { killed++; } };
  installSignalHandlers(proc, stopState);
  proc.emit('SIGINT');
  assert.strictEqual(killed, 1);
  assert.strictEqual(stopState.stop, true);
});

test('repoLive needs the skill on origin/main and in the local checkout', () => {
  assert.deepStrictEqual(repoLive({ onMain: true, inCheckout: true }), { live: true, reason: null });
  assert.deepStrictEqual(repoLive({ onMain: false, inCheckout: true }), { live: false, reason: 'no /implement-issue on origin/main' });
  assert.deepStrictEqual(repoLive({ onMain: true, inCheckout: false }), { live: false, reason: 'the local checkout has no /implement-issue (pull main or switch branch)' });
});
