// Pure logic for /work-backlog: which issue runs next, and what a finished run means.
// No I/O here; run.cjs does the gh, git, claude and file work. Rules: specs/2026-12-04-work-backlog-design.md.
'use strict';
const { ownerDecision, stamp } = require('../implement-issue/scripts/journal.cjs');

const RETRY = new Set(['running', 'failed', 'timed out']);
const key = (short, n) => `${short}-${n}`;
const statusOf = (journal) => (journal && journal.header && journal.header.Status) || null;

// { eligible, reason }. An issue runs at most once per /work-backlog run.
function eligibility({ short, issue, journal, hasOpenPr, attempted, webLive }) {
  const no = (reason) => ({ eligible: false, reason });
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name).toLowerCase());
  if (labels.includes('type: epic')) return no('epic');
  if (attempted && attempted.has(key(short, issue.number))) return no('already tried this run');
  const status = statusOf(journal);
  if (hasOpenPr) {
    if (status === 'PR opened (league only)') return { eligible: true, reason: 'web side left' };
    // The league PR is open but the web side stopped: the normal rules below decide.
    const siblingLeft = journal && journal.header['Stopped-at'] === 'sibling';
    if (!siblingLeft) return no('PR open');
  }
  if (!journal) return { eligible: true, reason: 'new' };
  if (RETRY.has(status)) return { eligible: true, reason: `retry (${status})` };
  if (status === 'needs owner') return ownerDecision(journal) ? { eligible: true, reason: 'owner answered' } : no('waiting for owner');
  if (status === 'waiting: web pipeline') return webLive ? { eligible: true, reason: 'web pipeline is live' } : no('waiting for web pipeline');
  if (status === 'PR opened' || status === 'PR opened (league only)') return no('last PR closed; reset Status to retry');
  return no(`unknown journal Status "${status}"`);
}

// League before web, then oldest first.
function orderIssues(items) {
  const rank = (s) => (s === 'league' ? 0 : 1);
  return [...items].sort((a, b) => rank(a.short) - rank(b.short)
    || String(a.issue.createdAt).localeCompare(String(b.issue.createdAt))
    || a.issue.number - b.issue.number);
}

// Every listed issue with its eligibility, in run order. journals/openPrs are Maps keyed "<short>-<N>".
function classify({ listed, journals, openPrs, attempted, webLive }) {
  return orderIssues(listed).map(({ short, issue }) => {
    const k = key(short, issue.number);
    const journal = journals.has(k) ? journals.get(k) : null;
    return { short, issue, journal, ...eligibility({ short, issue, journal, hasOpenPr: Boolean(openPrs.get(k)), attempted, webLive }) };
  });
}

function pickNext(state) {
  const next = classify(state).find((c) => c.eligible);
  return next ? { short: next.short, issue: next.issue, journal: next.journal } : null;
}

// What a finished run means, from the journal the pipeline wrote and GitHub's open PRs.
// statusToWrite is set when the orchestrator must correct the journal.
function outcome({ journal, hasOpenPr, timedOut }) {
  const status = statusOf(journal);
  if (timedOut) return { kind: 'timeout', statusToWrite: 'timed out' };
  if (status === 'needs owner') return { kind: 'needs', statusToWrite: null };
  if (status === 'PR opened (league only)') return { kind: 'partial', statusToWrite: null };
  if (status === 'PR opened') return { kind: 'pr', statusToWrite: null };
  if (hasOpenPr) return { kind: 'pr', statusToWrite: 'PR opened' };
  if (status === 'waiting: web pipeline') return { kind: 'waiting', statusToWrite: null };
  if (status === 'failed') return { kind: 'failed', statusToWrite: null };
  return { kind: 'failed', statusToWrite: 'failed' }; // the run ended without recording an outcome
}

function eventLine(kind, { ref, title, url, minutes, reason, journalPath } = {}) {
  switch (kind) {
    case 'start': return `▶ ${ref} started: ${title}`;
    case 'progress': return `… ${ref} ${reason}`;
    case 'pr': return `✔ ${ref} → ${url} (${minutes}m)`;
    case 'partial': return `✔ ${ref} → ${url} (${minutes}m), web side still to do (${journalPath})`;
    case 'needs': return `⏸ ${ref} needs you: ${reason} (${journalPath})`;
    case 'waiting': return `⏸ ${ref} waiting for web pipeline (${journalPath})`;
    case 'timeout': return `⌛ ${ref} timed out after ${minutes}m`;
    case 'failed': return `✖ ${ref} failed: ${reason}`;
    case 'skip': return `· ${ref} skipped: ${reason}`;
    case 'would': return `· ${ref} would run: ${title}`;
    default: throw new Error(`unknown event kind ${kind}`);
  }
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
function summaryMarkdown(rows, startedAt) {
  const lines = [`# /work-backlog run ${stamp(startedAt)}`, ''];
  if (!rows.length) return `${lines.join('\n')}No eligible issues.\n`;
  lines.push('| Issue | Result | Time | Journal |', '|---|---|---|---|');
  for (const r of rows) lines.push(`| ${cell(r.ref)} | ${cell(r.result)} | ${cell(r.minutes)}m | ${cell(r.journalPath)} |`);
  return `${lines.join('\n')}\n`;
}

module.exports = { key, eligibility, orderIssues, classify, pickNext, outcome, eventLine, summaryMarkdown };
