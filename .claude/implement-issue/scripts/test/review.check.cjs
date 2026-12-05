'use strict';
// Cases from the whole-branch review of the /work-backlog change.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { checkCommand } = require('../guard.cjs');
const J = require('../journal.cjs');
const { belongsToIssue } = require('../make-branch.cjs');
const { existingPrFor } = require('../open-pr.cjs');

const CLAUDE = path.resolve(__dirname, '..', '..', '..');
const onFeature = { branchOf: () => 'chore/1-x', cwd: '/repo' };

test('guard blocks refspecs that push every matching branch, main included', () => {
  for (const cmd of [
    'git push origin :',
    'git push origin +:',
    'git push origin "refs/heads/*:refs/heads/*"',
    'git push origin "+refs/heads/*:refs/heads/*"',
    'git push origin "*"',
  ]) assert.strictEqual(checkCommand(cmd, onFeature).blocked, true, cmd);
  assert.strictEqual(checkCommand('git push --force origin chore/1-x', onFeature).blocked, false);
});

test('owner text above the first heading survives a write', () => {
  const text = '# league#1: X\n\nStatus: needs owner\nUse option 2 please\n\n## Logs\n\n## Owner decision\n';
  const out = J.formatJournal(J.parseJournal(text));
  assert.ok(out.includes('Use option 2 please'), out);
  assert.strictEqual(J.parseJournal(out).header.Status, 'needs owner');
});

test('a duplicated section keeps both copies', () => {
  const text = '# league#1: X\n\nStatus: needs owner\n\n## Owner decision\nfirst\n\n## Logs\n- a\n\n## Owner decision\nsecond\n';
  const d = J.ownerDecision(J.parseJournal(text));
  assert.ok(d.includes('first') && d.includes('second'), d);
});

test('belongsToIssue: a branch belongs to an issue only when its commits reference it', () => {
  const same = [{ body: 'x\n\nRefs #31\n\nPipeline-Run: implement-issue' }];
  const sibling = [{ body: 'x\n\nRefs o/league#31\n\nPipeline-Run: implement-issue' }];
  assert.strictEqual(belongsToIssue(same, 31, 'o/web', 'o/web'), true);
  assert.strictEqual(belongsToIssue(sibling, 31, 'o/web', 'o/web'), false, 'league #31 sibling is not web #31');
  assert.strictEqual(belongsToIssue(sibling, 31, 'o/web', 'o/league'), true);
  assert.strictEqual(belongsToIssue([{ body: 'Refs #310' }], 31, 'o/web', 'o/web'), false);
});

test('existingPrFor only returns a PR that closes the issue', () => {
  const prs = [{ url: 'a', body: 'Closes o/league#31' }, { url: 'b', body: 'Closes #31' }];
  assert.strictEqual(existingPrFor(prs, 31, 'o/web', 'o/web').url, 'b');
  assert.strictEqual(existingPrFor(prs.slice(0, 1), 31, 'o/web', 'o/web'), null);
});

// make-branch with a real temp repo: a dirty existing worktree is not a "conflict".
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
test('resuming a dirty worktree rebases with the work kept, and is not a conflict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbd '));
  const origin = path.join(dir, 'github.com', 'o', 'repo.git').replace(/\\/g, '/');
  fs.mkdirSync(origin, { recursive: true });
  const clone = path.join(dir, 'repo');
  const other = path.join(dir, 'other');
  g(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  for (const d of [clone, other]) {
    g(dir, 'clone', '-q', origin, d);
    g(d, 'config', 'user.email', 't@t'); g(d, 'config', 'user.name', 't'); g(d, 'config', 'core.autocrlf', 'false');
  }
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  g(clone, 'add', '.'); g(clone, 'commit', '-q', '-m', 'init'); g(clone, 'push', '-q', 'origin', 'main');
  const env = { ...process.env, IMPLEMENT_ISSUE_WORKTREE_ROOT: path.join(dir, 'wt') };
  const run = () => JSON.parse(spawnSync(process.execPath, [path.join(__dirname, '..', 'make-branch.cjs'), '9', '--type', 'chore', '--title', 'x', '--cwd', clone], { encoding: 'utf8', env }).stdout);
  const first = run();
  assert.strictEqual(first.ok, true, JSON.stringify(first));
  g(first.path, 'config', 'user.email', 't@t'); g(first.path, 'config', 'user.name', 't');
  g(first.path, 'commit', '-q', '--allow-empty', '-m', 'wip\n\nRefs #9\n\nPipeline-Run: implement-issue');
  fs.writeFileSync(path.join(first.path, 'a.txt'), 'half-done work\n');
  g(other, 'pull', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(other, 'b.txt'), 'main moved\n');
  g(other, 'add', '.'); g(other, 'commit', '-q', '-m', 'main moves'); g(other, 'push', '-q', 'origin', 'main');
  const second = run();
  assert.strictEqual(second.ok, true, JSON.stringify(second));
  assert.strictEqual(second.conflict, undefined);
  assert.strictEqual(fs.readFileSync(path.join(first.path, 'a.txt'), 'utf8'), 'half-done work\n');
  execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { cwd: first.path });
});

const skill = () => fs.readFileSync(path.join(CLAUDE, 'skills', 'implement-issue', 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');

test('SKILL step 1 sets running only for a new journal', () => {
  const s = skill();
  assert.ok(!s.includes('Then `J status "JOURNAL" running` and log that the run started.'), 'unconditional running is gone');
  assert.ok(s.includes('Only when `init` printed `"created": true`'), 'running only for a new journal');
});

test('SKILL resume: needs owner is checked before an open PR, and sets running after take-decision', () => {
  const s = skill();
  const needs = s.indexOf('| Journal `Status` is `needs owner`');
  const pr = s.indexOf('| `pr` is set');
  assert.ok(needs > 0 && pr > 0 && needs < pr, 'needs-owner row comes first');
  assert.ok(s.includes('If true, `J status "JOURNAL" running`'), 'running after take-decision');
});

test('SKILL clears a stale owner decision before the resume check', () => {
  assert.ok(skill().includes('Delete `"RUN/owner-decision.md"` if it exists'));
});

test('SKILL passes --issue-repo to make-branch on the sibling side', () => {
  assert.match(skill(), /make-branch\.cjs` a second time, with `--cwd "<sibling repo path>" --issue-repo <league owner\/repo>`/);
});
