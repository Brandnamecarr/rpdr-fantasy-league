'use strict';
// make-branch.cjs against real temp git repos: a resumed branch is rebased onto origin/main.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'make-branch.cjs');
const TRAILER = 'Pipeline-Run: implement-issue';
const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function setup({ conflict }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb '));
  // A local bare repo whose path looks like github.com/o/repo, so repoInfo() accepts it.
  const origin = path.join(dir, 'github.com', 'o', 'repo.git').replace(/\\/g, '/');
  fs.mkdirSync(origin, { recursive: true });
  const clone = path.join(dir, 'repo');
  const other = path.join(dir, 'other');
  g(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  for (const d of [clone, other]) {
    g(dir, 'clone', '-q', origin, d);
    g(d, 'config', 'user.email', 't@t'); g(d, 'config', 'user.name', 't');
    g(d, 'config', 'core.autocrlf', 'false');
  }
  fs.writeFileSync(path.join(clone, 'a.txt'), 'one\n');
  g(clone, 'add', '.'); g(clone, 'commit', '-q', '-m', 'init'); g(clone, 'push', '-q', 'origin', 'main');
  g(other, 'pull', '-q', 'origin', 'main');
  g(other, 'checkout', '-q', '-b', 'chore/9-x');
  fs.writeFileSync(path.join(other, 'a.txt'), 'branch\n');
  g(other, 'commit', '-q', '-am', `branch work\n\nRefs #9\n${TRAILER}`);
  g(other, 'push', '-q', 'origin', 'chore/9-x');
  g(other, 'checkout', '-q', 'main');
  if (conflict) fs.writeFileSync(path.join(other, 'a.txt'), 'main change\n');
  else fs.writeFileSync(path.join(other, 'b.txt'), 'new on main\n');
  g(other, 'add', '.'); g(other, 'commit', '-q', '-m', 'main moves'); g(other, 'push', '-q', 'origin', 'main');
  return { dir, clone };
}

function run(clone, dir) {
  const r = spawnSync(process.execPath, [SCRIPT, '9', '--type', 'chore', '--title', 'x', '--cwd', clone], {
    encoding: 'utf8', env: { ...process.env, IMPLEMENT_ISSUE_WORKTREE_ROOT: path.join(dir, 'wt') },
  });
  return JSON.parse(r.stdout);
}

test('resumed branch is rebased onto origin/main', () => {
  const { dir, clone } = setup({ conflict: false });
  const r = run(clone, dir);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.resumed, true);
  assert.strictEqual(r.rebased, true);
  execFileSync('git', ['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { cwd: r.path });
});

test('a rebase conflict aborts and reports the files', () => {
  const { dir, clone } = setup({ conflict: true });
  const r = run(clone, dir);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.conflict, true);
  assert.deepStrictEqual(r.files, ['a.txt']);
  assert.strictEqual(g(path.join(dir, 'wt', 'repo-9'), 'status', '--porcelain'), '');
});
