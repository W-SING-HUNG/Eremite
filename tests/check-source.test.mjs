import { realpathSync } from 'node:fs';
import { windowsInputs } from '../scripts/windows-product-inputs.mjs';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { inspect } from '../scripts/check-source.mjs';
const example = ['ghp', 'x'.repeat(36)].join('_');
const text = value => Buffer.from(value);
for (const file of ['credentials/record.json','accounts.db','backup.sqlite','.env.local','tls/server.key'])
  assert.ok(inspect(file,text('x')).length);
assert.ok(inspect('package.json',text(example)).length);
assert.ok(inspect('nested.gz',gzipSync(text(example))).length);
assert.ok(inspect('image.png',Buffer.from(example,'utf16le')).length);
assert.ok(inspect('source.js',text('user'+'@'+'mailhost.com')).length);
assert.equal(inspect('sample.txt', text('user@example.org')).length,0);
assert.equal(inspect('LICENSE', text('user'+'@'+'mailhost.com')).length,0);
assert.ok(inspect('LICENSE',text(example)).length);
const root = realpathSync(process.cwd());
const inputs = windowsInputs(root);
const manifest = inputs.join('\n');
for (const name of ['../outside', 'src/../NOTICE', 'scripts/missing-input.mjs', 'scripts/.env', 'LICENSE', 'src/data/sample'])
  assert.throws(() => windowsInputs(root, manifest + '\n' + name));
for (const name of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md', 'scripts/native-tool-worker.mjs', ...inputs.filter(file => file.startsWith('vendor/'))])
  assert.throws(() => windowsInputs(root, inputs.filter(file => file !== name).join('\n')));
console.log('Source and Windows input policy regressions passed');
