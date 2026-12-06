'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const J = require('../journal.cjs');
const { aiPaths } = require('../lib.cjs');

const SCRIPT = path.join(__dirname, '..', 'journal.cjs');
const fresh = () => J.formatJournal(J.newJournal({ short: 'league', n: 130, title: 'T' }));

test('newJournal formats the spec layout', () => {
  const text = fresh();
  assert.ok(text.startsWith('# league#130: T\n\nStatus: running\nStopped-at: -\n'), text);
  assert.match(text, /^Design: \.\.\/plan-files\/league-130\.md$/m);
  assert.match(text, /^Code plan: \.\.\/code-plans\/league-130\.md$/m);
  const order = ['## Logs', '## Decisions', '## Open question', '## Owner decision'].map((h) => text.indexOf(`\n${h}\n`));
  assert.ok(order.every((i) => i > 0), 'all headings present');
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'headings in order');
  assert.ok(text.endsWith(`${J.PLACEHOLDER}\n`));
});

test('round trip', () => {
  const text = fresh();
  assert.strictEqual(J.formatJournal(J.parseJournal(text)), text);
});

test('appendLine adds a stamped bullet', () => {
  const j = J.appendLine(J.parseJournal(fresh()), 'Logs', 'designer', 'picked A', new Date(2026, 11, 4, 17, 3));
  assert.ok(j.sections.Logs.trimEnd().endsWith('- 2026-12-04 17:03 designer: picked A'), j.sections.Logs);
});

test('ownerDecision is null for placeholder only, text otherwise', () => {
  const j = J.parseJournal(fresh());
  assert.strictEqual(J.ownerDecision(j), null);
  j.sections['Owner decision'] = `${J.PLACEHOLDER}\nUse option 2.\n`;
  assert.strictEqual(J.ownerDecision(j), 'Use option 2.');
});

test('parse tolerates a deleted placeholder and missing sections', () => {
  const text = '# league#7: X\n\nStatus: needs owner\nStopped-at: design\n\n## Logs\n- a\n\n## Owner decision\nOption 1\n';
  const j = J.parseJournal(text);
  assert.strictEqual(J.ownerDecision(j), 'Option 1');
  const out = J.formatJournal(j);
  const order = ['## Logs', '## Decisions', '## Open question', '## Owner decision'].map((h) => out.indexOf(`\n${h}\n`));
  assert.ok(order.every((i) => i > 0), out);
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order);
  assert.ok(out.includes(`## Owner decision\n${J.PLACEHOLDER}\nOption 1\n`), out);
  assert.strictEqual(J.parseJournal(out).header.Status, 'needs owner');
});

test('takeDecision moves the decision into Decisions and resets', () => {
  const j = J.parseJournal(fresh());
  j.sections['Owner decision'] = `${J.PLACEHOLDER}\nUse option 2.\n`;
  const r = J.takeDecision(j, new Date(2026, 11, 4, 9, 5));
  assert.strictEqual(r.decision, 'Use option 2.');
  assert.ok(r.journal.sections.Decisions.trimEnd().endsWith('- 2026-12-04 09:05 owner: Use option 2.'));
  assert.strictEqual(J.ownerDecision(r.journal), null);
});

test('CLI works in a dir with a space', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jr '));
  const file = path.join(dir, 'issue-files', 'league-5.md');
  const titleFile = path.join(dir, 'title.txt');
  fs.writeFileSync(titleFile, 'Fix the thing\n');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.strictEqual(run('init', file, '--title-file', titleFile, '--short', 'league', '--n', '5').created, true);
  run('log', file, 'designer', 'started', 'work');
  run('status', file, 'needs owner', '--stopped-at', 'design');
  const shown = run('show', file);
  assert.strictEqual(shown.header.Status, 'needs owner');
  assert.strictEqual(shown.header['Stopped-at'], 'design');
  assert.strictEqual(shown.hasDecision, false);
  const before = fs.readFileSync(file, 'utf8');
  assert.match(before, /designer: started work/);
  assert.strictEqual(run('init', file, '--title-file', titleFile, '--short', 'league', '--n', '5').created, false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('CLI take-decision writes the decision out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jr '));
  const file = path.join(dir, 'web-3.md');
  const j = J.newJournal({ short: 'web', n: 3, title: 'X' });
  j.sections['Owner decision'] = `${J.PLACEHOLDER}\nGo with B.\n`;
  fs.writeFileSync(file, J.formatJournal(j));
  const outFile = path.join(dir, 'decision.md');
  const r = spawnSync(process.execPath, [SCRIPT, 'take-decision', file, '--out', outFile], { encoding: 'utf8' });
  assert.strictEqual(JSON.parse(r.stdout).found, true);
  assert.strictEqual(fs.readFileSync(outFile, 'utf8').trim(), 'Go with B.');
  const r2 = spawnSync(process.execPath, [SCRIPT, 'take-decision', file, '--out', outFile], { encoding: 'utf8' });
  assert.strictEqual(JSON.parse(r2.stdout).found, false);
});

test('aiPaths', () => {
  assert.ok(aiPaths('web', 31).journal.endsWith(path.join('AI', 'issue-files', 'web-31.md')));
  assert.ok(aiPaths('league', 2).design.endsWith(path.join('AI', 'plan-files', 'league-2.md')));
  assert.ok(aiPaths('league', 2).plan.endsWith(path.join('AI', 'code-plans', 'league-2.md')));
  assert.ok(aiPaths('web', 31).run.endsWith(path.join('AI', 'runs', 'web-31')));
});
