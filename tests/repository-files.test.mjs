import assert from 'node:assert/strict';
import { inspect, isGitHubPrivacyEmail } from '../scripts/check-source.mjs';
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
const author = '123+example@users.noreply.github.com';
const committer = 'noreply@github.com';
const identity = address => Buffer.from('Author <' + author + '>\nCommitter <' + address + '>');
for (const address of [author, committer]) {
  assert(isGitHubPrivacyEmail(address));
  assert.deepEqual(inspect('new commit identity', identity(address)), []);
}
for (const address of ['user' + '@github.com', 'x+' + committer, committer + '.org', 'x' + '@sub.users.noreply.github.com']) {
  assert(!isGitHubPrivacyEmail(address));
  const findings = inspect('new commit identity', identity(address));
  assert(findings.some(row => row.rule === 'contact'));
  assert(!JSON.stringify(findings).includes(address));
}
assert(!isGitHubPrivacyEmail('sample@example.org'));
assert(inspect('new commit identity', Buffer.concat([identity(committer), synthetic])).length > 0);
console.log('Repository files and commit identities checked');
