#!/usr/bin/env node
// The per-issue journal in AI/issue-files/<short>-<N>.md. This script is the only writer of its
// structure: agents and the orchestrator call it instead of editing the file, so the format holds.
//   node journal.cjs init <file> --title-file <t> --short <league|web> --n <N>   creates it if missing
//   node journal.cjs log <file> <agent> <message...>                              appends to ## Logs
//   node journal.cjs decision <file> <agent> <message...>                         appends to ## Decisions
//   node journal.cjs status <file> <status> [--stopped-at <step>] [--pr <url>]    updates the header
//   node journal.cjs question <file> <question.md>                                replaces ## Open question
//   node journal.cjs take-decision <file> --out <decision.md>                     consumes ## Owner decision
//   node journal.cjs show <file>                                                  {exists, header, hasDecision}
// The owner writes under ## Owner decision by hand. Nothing else ever writes there.
'use strict';
const fs = require('fs');
const path = require('path');

const PLACEHOLDER = '<!-- Write your decision below this line, then run /work-backlog again. -->';
const SECTIONS = ['Logs', 'Decisions', 'Open question', 'Owner decision'];
const HEADER_KEYS = ['Status', 'Stopped-at', 'Updated', 'Design', 'Code plan', 'PR'];

const pad = (n) => String(n).padStart(2, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function newJournal({ short, n, title }, now = new Date()) {
  return {
    title: `${short}#${n}: ${String(title || '').trim()}`,
    header: {
      Status: 'running',
      'Stopped-at': '-',
      Updated: stamp(now),
      Design: `../plan-files/${short}-${n}.md`,
      'Code plan': `../code-plans/${short}-${n}.md`,
      PR: '-',
    },
    sections: { Logs: '', Decisions: '', 'Open question': '', 'Owner decision': PLACEHOLDER },
    extra: [],
  };
}

// Drop blank lines at both ends, keep everything in between.
function trimBlank(lines) {
  let a = 0; let b = lines.length;
  while (a < b && !lines[a].trim()) a++;
  while (b > a && !lines[b - 1].trim()) b--;
  return lines.slice(a, b);
}

function parseJournal(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  // preamble: anything the owner typed in the header area that isn't a header line. Kept, never dropped.
  const j = { title: '', header: {}, sections: {}, extra: [], preamble: [] };
  for (const k of HEADER_KEYS) j.header[k] = '-';
  for (const s of SECTIONS) j.sections[s] = '';
  let current = null;
  let body = [];
  // A heading that appears twice keeps both bodies, in order.
  const join = (a, b) => (a && b ? `${a}\n\n${b}` : a || b);
  const flush = () => {
    if (current === null) return;
    const content = trimBlank(body).join('\n');
    if (SECTIONS.includes(current)) j.sections[current] = join(j.sections[current], content);
    else {
      const prev = j.extra.find((e) => e.name === current);
      if (prev) prev.body = join(prev.body, content); else j.extra.push({ name: current, body: content });
    }
  };
  for (const line of lines) {
    const h = line.match(/^## (.+?)\s*$/);
    if (h) { flush(); current = h[1]; body = []; continue; }
    if (current !== null) { body.push(line); continue; }
    const t = line.match(/^# (.+?)\s*$/);
    if (t && !j.title) { j.title = t[1]; continue; }
    const kv = line.match(/^([A-Za-z -]+?):\s*(.*?)\s*$/);
    if (kv && HEADER_KEYS.includes(kv[1])) { j.header[kv[1]] = kv[2] || '-'; continue; }
    if (line.trim()) j.preamble.push(line);
  }
  flush();
  return j;
}

function ownerBody(body) {
  const rest = trimBlank(String(body || '').split('\n').filter((l) => l.trim() !== PLACEHOLDER));
  return rest.join('\n');
}

function formatJournal(j) {
  const out = [`# ${j.title}`, ''];
  for (const k of HEADER_KEYS) out.push(`${k}: ${(j.header && j.header[k]) || '-'}`);
  out.push('');
  if (j.preamble && j.preamble.length) out.push(...j.preamble, '');
  const all = SECTIONS.map((name) => {
    let body = (j.sections && j.sections[name]) || '';
    if (name === 'Owner decision') {
      const rest = ownerBody(body);
      body = rest ? `${PLACEHOLDER}\n${rest}` : PLACEHOLDER;
    }
    return { name, body };
  }).concat(j.extra || []);
  all.forEach((s, i) => {
    out.push(`## ${s.name}`);
    if (s.body) out.push(s.body);
    if (i < all.length - 1) out.push('');
  });
  return out.join('\n') + '\n';
}

const clone = (j) => JSON.parse(JSON.stringify(j));
const oneLine = (s) => String(s).replace(/\s*\r?\n\s*/g, ' ').trim();

function appendLine(j, section, agent, message, now = new Date()) {
  const r = clone(j);
  const line = `- ${stamp(now)} ${agent}: ${oneLine(message)}`;
  r.sections[section] = r.sections[section] ? `${r.sections[section]}\n${line}` : line;
  return r;
}

function setHeader(j, fields) {
  const r = clone(j);
  for (const [k, v] of Object.entries(fields)) if (HEADER_KEYS.includes(k) && v !== undefined) r.header[k] = String(v);
  return r;
}

function ownerDecision(j) {
  const rest = ownerBody(j.sections['Owner decision']);
  return rest || null;
}

function takeDecision(j, now = new Date()) {
  const decision = ownerDecision(j);
  if (!decision) return { journal: j, decision: null };
  let r = appendLine(j, 'Decisions', 'owner', decision, now);
  r.sections['Owner decision'] = PLACEHOLDER;
  r = setHeader(r, { Updated: stamp(now) });
  return { journal: r, decision };
}

function read(file) {
  return fs.existsSync(file) ? parseJournal(fs.readFileSync(file, 'utf8')) : null;
}

function write(file, j) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, formatJournal(j));
  fs.renameSync(tmp, file);
}

module.exports = {
  PLACEHOLDER, SECTIONS, HEADER_KEYS, stamp, newJournal, parseJournal, formatJournal,
  appendLine, setHeader, ownerDecision, takeDecision, read, write,
};

if (require.main === module) {
  const { parseArgs, out, fail, readTitle } = require('./lib.cjs');
  const [cmd, file, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  try {
    if (!cmd || !file) fail('Usage: journal.cjs <init|log|decision|status|question|take-decision|show> <file> ...');
    const abs = path.resolve(file);
    const need = () => { const j = read(abs); if (!j) fail(`No journal at ${abs}. Run init first.`); return j; };
    if (cmd === 'init') {
      if (fs.existsSync(abs)) { out({ ok: true, created: false, path: abs }); process.exit(0); }
      if (!args.short || !args.n) fail('init needs --short and --n');
      write(abs, newJournal({ short: args.short, n: args.n, title: readTitle(args) || '' }));
      out({ ok: true, created: true, path: abs });
    } else if (cmd === 'log' || cmd === 'decision') {
      const [agent, ...words] = args._;
      if (!agent || !words.length) fail(`${cmd} needs <agent> <message>`);
      const now = new Date();
      write(abs, setHeader(appendLine(need(), cmd === 'log' ? 'Logs' : 'Decisions', agent, words.join(' '), now), { Updated: stamp(now) }));
      out({ ok: true });
    } else if (cmd === 'status') {
      const status = args._[0];
      if (!status) fail('status needs <status>');
      const fields = { Status: status, Updated: stamp() };
      if (typeof args['stopped-at'] === 'string') fields['Stopped-at'] = args['stopped-at'];
      if (typeof args.pr === 'string') fields.PR = args.pr;
      write(abs, setHeader(need(), fields));
      out({ ok: true });
    } else if (cmd === 'question') {
      const src = args._[0];
      if (!src) fail('question needs <question.md>');
      const j = need();
      j.sections['Open question'] = trimBlank(fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n').split('\n')).join('\n');
      write(abs, setHeader(j, { Updated: stamp() }));
      out({ ok: true });
    } else if (cmd === 'take-decision') {
      if (typeof args.out !== 'string') fail('take-decision needs --out <file>');
      const { journal, decision } = takeDecision(need());
      if (!decision) { out({ ok: true, found: false }); process.exit(0); }
      fs.writeFileSync(args.out, `${decision}\n`);
      write(abs, journal);
      out({ ok: true, found: true, out: path.resolve(args.out) });
    } else if (cmd === 'show') {
      const j = read(abs);
      out(j ? { ok: true, exists: true, header: j.header, hasDecision: Boolean(ownerDecision(j)) } : { ok: true, exists: false });
    } else fail(`Unknown command: ${cmd}`);
  } catch (e) {
    fail(e.message);
  }
}
