#!/usr/bin/env node
// Creates (or resumes) the isolated worktree and branch for an issue.
//   node make-branch.cjs <N> --type <bug|feature|refactor|chore> --title "<issue title>" [--cwd <repo>] [--issue-repo o/r]
// --issue-repo: the repo the issue lives in, when it isn't this one (the sibling side of a league issue).
// Branch: <type>/<N>-<slug> from a fresh origin/main. Worktree: <worktreeRoot>/<repo>-<N>.
// If a remote branch for issue N already exists it is reused, but only when every commit on it
// carries the pipeline trailer (so the pipeline never builds on someone else's work).
// Prints {ok, branch, path, resumed}.
'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig, git, repoInfo, mainRoot, worktreeRoot, out, parseArgs, readTitle, fail } = require('./lib.cjs');

function slugify(title) {
  const words = String(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  let slug = '';
  for (const w of words) {
    const next = slug ? `${slug}-${w}` : w;
    if (next.length > 40) break;
    slug = next;
  }
  return slug || 'work';
}

function branchName(type, n, title) {
  return `${type}/${n}-${slugify(title)}`;
}

function foreignCommits(commits, trailer) {
  return commits.filter((c) => !String(c.body).includes(trailer));
}

function commitsOn(ref, cwd) {
  const raw = git(['log', `origin/main..${ref}`, '--format=%H%x00%B%x1e'], cwd);
  return raw.split('\x1e').map((s) => s.trim()).filter(Boolean).map((s) => {
    const [sha, body] = s.split('\x00');
    return { sha, body: body || '' };
  });
}

// True when the branch's commits are for this issue: the pipeline's commits carry "Refs #N" (same
// repo) or "Refs <owner>/<repo>#N" (a sibling branch for an issue in another repo). Branch names
// alone collide: web's sibling branch for league #N looks like a branch for web #N.
function belongsToIssue(commits, n, branchRepoFull, issueRepoFull) {
  if (!commits.length) return true;
  const esc = String(issueRepoFull).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const full = new RegExp(`\\bRefs\\s+${esc}#${n}(?!\\d)`, 'i');
  const bare = new RegExp(`\\bRefs\\s+#${n}(?!\\d)`, 'i');
  const same = String(branchRepoFull).toLowerCase() === String(issueRepoFull).toLowerCase();
  return commits.some((c) => full.test(c.body) || (same && bare.test(c.body)));
}

function remoteBranchFor(n, cwd, branchRepoFull, issueRepoFull) {
  const heads = git(['ls-remote', '--heads', 'origin'], cwd).split(/\r?\n/)
    .map((l) => (l.split('\t')[1] || '').replace('refs/heads/', ''))
    .filter((b) => new RegExp(`^[\\w-]+/${n}-`).test(b));
  return heads.find((b) => belongsToIssue(commitsOn(`origin/${b}`, cwd), n, branchRepoFull, issueRepoFull)) || null;
}

// A resumed branch is replayed onto the current origin/main, so work always builds on the latest
// main. Returns true when commits moved. Uncommitted work left by an interrupted run is kept
// (--autostash). On a real conflict the rebase is aborted (the worktree stays on the branch's old
// head) and the run fails with conflict: true and the files, which /implement-issue turns into a
// needs-owner stop. Any other rebase error is a plain failure.
function rebaseOntoMain(wt, branch) {
  const before = git(['rev-parse', 'HEAD'], wt);
  try {
    git(['rebase', '--autostash', 'origin/main'], wt);
  } catch (e) {
    let files = [];
    try { files = git(['diff', '--name-only', '--diff-filter=U'], wt).split(/\r?\n/).filter(Boolean); } catch { /* none */ }
    try { git(['rebase', '--abort'], wt); } catch { /* nothing to abort */ }
    if (files.length) {
      fail(`Rebasing ${branch} onto origin/main conflicts in: ${files.join(', ')}. The owner must decide how to resolve it.`,
        { conflict: true, files, branch, path: wt });
    }
    fail(`Rebasing ${branch} onto origin/main failed: ${e.stderr ? String(e.stderr).trim() : e.message}`, { branch, path: wt });
  }
  return git(['rev-parse', 'HEAD'], wt) !== before;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  args.title = readTitle(args);
  const n = args._[0];
  const cwd = path.resolve(args.cwd || process.cwd());
  try {
    if (!/^\d+$/.test(n || '') || !args.type || !args.title) fail('Usage: make-branch.cjs <N> --type <type> (--title "<title>" | --title-file <path>) [--title-prefix "WIP: "]');
    const cfg = loadConfig();
    const root = mainRoot(cwd);
    const { repo, full } = repoInfo(root);
    git(['fetch', 'origin', '--prune'], root);

    const existing = remoteBranchFor(n, root, full, args['issue-repo'] || full);
    const branch = existing || branchName(args.type, n, args.title);
    const wt = path.join(worktreeRoot(root), `${repo}-${n}`);

    if (existing) {
      const foreign = foreignCommits(commitsOn(`origin/${existing}`, root), cfg.commitTrailer);
      if (foreign.length) {
        fail(`Branch ${existing} has ${foreign.length} commit(s) not made by the pipeline. The owner must decide what to do with it.`, { branch: existing, foreign: foreign.map((c) => c.sha) });
      }
    }

    if (fs.existsSync(wt)) {
      const current = git(['rev-parse', '--abbrev-ref', 'HEAD'], wt);
      if (current !== branch) fail(`Worktree ${wt} exists on ${current}, not ${branch}.`, { path: wt });
      out({ ok: true, branch, path: wt, resumed: true, rebased: rebaseOntoMain(wt, branch) });
      process.exit(0);
    }

    fs.mkdirSync(path.dirname(wt), { recursive: true });
    const localExists = (() => { try { git(['rev-parse', '--verify', `refs/heads/${branch}`], root); return true; } catch { return false; } })();
    if (existing) {
      if (localExists) git(['worktree', 'add', wt, branch], root);
      else git(['worktree', 'add', '--no-track', '-b', branch, wt, `origin/${existing}`], root);
      git(['merge', '--ff-only', `origin/${existing}`], wt);
      out({ ok: true, branch, path: wt, resumed: true, rebased: rebaseOntoMain(wt, branch) });
      process.exit(0);
    }
    if (localExists) fail(`Local branch ${branch} exists but was never pushed. The owner must push or delete it first.`, { branch });
    // --no-track: the new branch must not track origin/main, so a bare `git push` can't target main.
    git(['worktree', 'add', '--no-track', '-b', branch, wt, 'origin/main'], root);
    out({ ok: true, branch, path: wt, resumed: false });
  } catch (e) {
    fail(e.stderr ? String(e.stderr).trim() : e.message);
  }
}

module.exports = { slugify, branchName, foreignCommits, belongsToIssue };
