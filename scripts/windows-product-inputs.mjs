import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

const required = [
  'package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md',
  'cloud/sync/native-host.mjs', 'cloud/sync/native-tools.mjs', 'cloud/sync/native-tool-options.mjs',
  'scripts/private-directory.mjs', 'scripts/windows-account.mjs', 'scripts/windows-credential-store.ps1', 'scripts/native-tool-worker.mjs',
  'src/modules/automations/tools/native-format-policy.mjs',
];

export function windowsInputs(root, manifest = readFileSync(path.join(root, 'scripts/windows-product-inputs.txt'), 'utf8')) {
  const files = manifest.trim().split(/\r?\n/u);
  const seen = new Set();
  for (const file of files) {
    const key = file.toLowerCase();
    if (seen.has(key)) throw Error('Duplicate Windows input: ' + file);
    seen.add(key);
    if ((!required.includes(file) && !/^(?:src|cloud\/sync|scripts|vendor|db\/migrations)\//u.test(file))
      || file.split('/').some(segment => !segment || segment.startsWith('.') || /^(?:data|node_modules)$/iu.test(segment))
      || /[\\:\0]/u.test(file)) throw Error('Invalid Windows input: ' + file);
    const absolute = path.join(root, file);
    if (!lstatSync(absolute).isFile() || realpathSync(absolute) !== absolute)
      throw Error('Unverified Windows input: ' + file);
  }
  for (const file of required) assert(files.includes(file), 'Missing Windows input: ' + file);
  const { dependencies } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const packages = Object.values(dependencies).filter(ref => ref.startsWith('file:')).map(ref => ref.slice(5));
  assert.deepEqual(files.filter(file => file.startsWith('vendor/')).sort(), packages.sort(), 'Windows dependencies differ from package.json');
  return files;
}
