// Checks an issue draft before `gh issue create`.
// Usage: node .claude/skills/create-issue/check-issue.cjs <body-file> "<label>" "<label>" ...
// Runs the same definition-of-ready check the sync-readiness-labels workflow runs
// (.github/scripts/workflow-checks.cjs), plus the create-issue rules in SKILL.md.
const fs = require('fs');
const path = require('path');
const { sections, meaningful, checkReady } = require(path.join(process.cwd(), '.github/scripts/workflow-checks.cjs'));

const [bodyFile, ...labels] = process.argv.slice(2);
if (!bodyFile) {
  console.error('Usage: node .claude/skills/create-issue/check-issue.cjs <body-file> "<label>" ...');
  process.exit(2);
}
const body = fs.readFileSync(bodyFile, 'utf8');
const problems = checkReady({ body, labels });

if (!labels.includes('needs-refinement')) problems.push('Add the `needs-refinement` label.');
if (labels.includes('ready-for-dev')) problems.push('Remove `ready-for-dev`: only the owner adds it.');
if (labels.includes('skip-issue-check')) problems.push('Remove `skip-issue-check`: it is for PRs, owner-only.');

const s = sections(body);
const expected = ['description', 'justification', 'acceptance criteria'];
const headings = Object.keys(s);
for (const h of headings) {
  if (!expected.includes(h)) problems.push(`Unexpected heading "${h}". Use only Description, Justification and Acceptance Criteria; use bold labels inside a section instead.`);
}
if (headings.filter((h) => expected.includes(h)).join('|') !== expected.filter((h) => h in s).join('|')) {
  problems.push('Put the headings in this order: Description, Justification, Acceptance Criteria.');
}

const justification = s['justification'];
if (!justification) {
  problems.push('Missing a `### Justification` section between Description and Acceptance Criteria.');
} else {
  const reason = justification.filter((l) => !l.trim().startsWith('**Open questions:**'));
  if (meaningful(reason).length === 0) problems.push('The **Justification** is empty. Say why this is worth doing now, with evidence.');
  if (!justification.some((l) => l.trim().startsWith('**Open questions:**'))) {
    problems.push('The Justification is missing the `**Open questions:**` line. Write "None." if there are none.');
  }
}

const criteria = meaningful(s['acceptance criteria'] || []);
for (const c of criteria) {
  if (/^(investigate|decide|confirm|look into|figure out|research|explore)\b/i.test(c) || /^root cause\b/i.test(c)) {
    problems.push(`Acceptance criterion "${c}" is a task, not an outcome. Move it to **Open questions:** and write the testable end state.`);
  }
}

if (problems.length) {
  console.log(problems.map((p) => `- ${p}`).join('\n'));
  process.exit(1);
}
console.log('OK: ready to create.');
