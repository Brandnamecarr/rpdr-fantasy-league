'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { prClosesIssue } = require('../lib.cjs');

test('prClosesIssue: same-repo closing keywords', () => {
  assert.strictEqual(prClosesIssue('Closes #130', 130, 'o/l', 'o/l'), true);
  assert.strictEqual(prClosesIssue('fixes #5', 5, 'o/r', 'o/r'), true);
  assert.strictEqual(prClosesIssue('## Related Issue\nResolves #7\n', 7, 'o/r', 'o/r'), true);
});

test('prClosesIssue: whole numbers only, closing keywords only', () => {
  assert.strictEqual(prClosesIssue('Closes #13', 130, 'o/l', 'o/l'), false);
  assert.strictEqual(prClosesIssue('Closes #1300', 130, 'o/l', 'o/l'), false);
  assert.strictEqual(prClosesIssue('Relates to #130', 130, 'o/l', 'o/l'), false);
  assert.strictEqual(prClosesIssue('', 130, 'o/l', 'o/l'), false);
});

test('prClosesIssue: a web sibling PR closes the league issue, not web #N', () => {
  assert.strictEqual(prClosesIssue('Closes o/l#31', 31, 'o/w', 'o/l'), true);
  assert.strictEqual(prClosesIssue('Closes o/l#31', 31, 'o/w', 'o/w'), false);
  assert.strictEqual(prClosesIssue('Closes O/L#31', 31, 'o/w', 'o/l'), true);
});
