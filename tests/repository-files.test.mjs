import assert from 'node:assert/strict';
import { inspect } from '../scripts/check-source.mjs';
import { readFileSync } from 'node:fs';

const published = ['.github/workflows/ci.yml', '.github/pull_request_template.md', '.github/ISSUE_TEMPLATE/config.yml',
  '.github/ISSUE_TEMPLATE/bug_report.yml', '.githooks/pre-commit', '.githooks/commit-msg'];
const synthetic = Buffer.from(['ghp', 'X'.repeat(40)].join('_'));
for (const name of published) {
  assert.deepEqual(inspect(name, readFileSync(name)), []);
  assert(inspect(name, synthetic).length > 0);
}
for (const name of ['.github/extra.yml', '.github/workflows/extra.yml', '.githooks/other', 'nested.zip!.github/workflows/ci.yml']) {
  assert(inspect(name, Buffer.from('example')).some(row => row.rule === 'private-or-generated-file'));
}
console.log('Repository files checked');
