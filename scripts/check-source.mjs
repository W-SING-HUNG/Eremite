import { windowsInputs } from './windows-product-inputs.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { inspectPublicBytes } from './public-bytes.mjs';

const generated = new Set(['node_modules','.next','.next-cloud','.next-dev','coverage','.git','.qa','data']);
const hash = data => createHash('sha256').update(data).digest('hex');
const knownRoot = /^(?:\.env\.example|\.gitignore|\.gitattributes|LICENSE|NOTICE|README(?:\.en)?\.md|SECURITY\.md|SUPPORT\.md|CONTRIBUTING\.md|THIRD-PARTY-NOTICES\.md|CITATION\.cff|package(?:-lock)?\.json|next\.config\.ts|next-env\.d\.ts|tsconfig\.json)$/;
const directories = new Set(['src','scripts','tests','vendor','cloud','db','docs','.github','.githooks']);
const denied = [
  /(?:^|[^\w])(?:gh[pousr]_[\w-]{25,}|github_pat_[\w-]{25,}|AKIA[\dA-Z]{16}|sk-(?:proj-)?[\w-]{25,}|npm_\w{30,}|xox[baprs]-[\w-]{24,})/u,
  /-----BEGIN (?:EC |DSA |OPENSSH |RSA |ENCRYPTED )?PRIVATE KEY-----/u,
  /https?:\/\/[^\s/:@]+:[^\s/@]{8,}@/iu,
  /\b[A-Z]:[\\/]+Users[\\/]+[^\s]+|\/(?:Users|home)\/(?!runner(?:\/|\b))[^\s]+/iu,
  /(?:Co-authored-by|Signed-off-by):\s+.+@/iu,
];
export function isGitHubPrivacyEmail(address) {
  return /^(?:[^@\s<>]+@users\.noreply\.github\.com|noreply@github\.com)$/iu.test(address);
}

export function inspect(name, data) {
  const scan = (where, text, options = {}) => {
    const findings = [];
    const normalized = text.normalize('NFKC');
    if (denied.some(rule => rule.test(normalized))) findings.push({location:where,rule:'credential-or-path'});
    if (!options.thirdPartyAttribution && !/(?:^|\/)(?:LICENSE(?:\.[^/]+)?|NOTICE|THIRD-PARTY-NOTICES(?:\.md)?)$/iu.test(where)) {
      for (const item of normalized.matchAll(/(?<![\w.%+-])[\w.%+-]+@([\w.-]+\.[a-z]{2,})\b/giu)) {
        if (!isGitHubPrivacyEmail(item[0]) && !/(?:^|\.)(?:example\.(?:com|org|net)|invalid|test)$/iu.test(item[1])) {
          findings.push({location:where,rule:'contact'}); break;
        }
      }
    }
    return findings;
  };
  return inspectPublicBytes(name, data, scan);
}

export function verifySource(root, strict = false) {
  const failures = [];
  let count = 0;
  const read = f => readFileSync(path.join(root, f));
  const manifest = JSON.parse(read('cloud/web/vendor/pdf-assets.json'));
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.version,lock.packages[''].version);
  assert.equal(lock.packages[''].license,pkg.license);
  assert.match(read('LICENSE').toString(), /Apache License/);
  assert.ok(read('NOTICE').toString().includes(pkg.author));
  const packages = new Set();
  for (const [name, ref] of Object.entries(pkg.dependencies)) {
    if (!ref.startsWith('file:')) continue;
    const file = ref.slice(5);
    assert.match(file,/^vendor\/[a-z-]+\/[a-z0-9.-]+\.tgz$/u);
    packages.add(file);
    const entry = lock.packages['node_modules/' + name];
    assert.equal(entry.license,pkg.license);
    assert.equal(entry.resolved,ref);
    assert.equal('sha512-' + createHash('sha512').update(read(file)).digest('base64'), entry.integrity);
  }
  assert.equal(packages.size,2);
  windowsInputs(root);
  function visit(parent = '') {
    for (const name of readdirSync(path.join(root,parent))) {
      const rel = parent ? parent + '/' + name : name;
      if (!strict && (generated.has(name) || name.endsWith('.tsbuildinfo') || (name.startsWith('.env') && name !== '.env.example'))) continue;
      if (generated.has(name)) { failures.push({location:rel,rule:'local-storage'}); continue; }
      const info = lstatSync(path.join(root,rel));
      if (info.isSymbolicLink()) throw Error('Linked entry: '+rel);
      if (info.isDirectory()) {
        if (!parent && !directories.has(name)) throw Error('Unknown directory: '+rel);
        visit(rel); continue;
      }
      if (!info.isFile() || (!parent && !knownRoot.test(name))) throw Error('Unexpected entry: '+rel);
      if (name.endsWith('.tgz') && !packages.has(rel)) throw Error('Unknown tarball: '+rel);
      if (/^cloud\/web\/vendor\/pdf(?:\.worker)?\.mjs$/u.test(rel)) {
        assert.equal(hash(read(rel)),manifest.files[rel]); continue;
      }
      failures.push(...inspect(rel,read(rel)));
      count++;
    }
  }
  visit();
  if (failures.length) throw Error(JSON.stringify(failures.slice(0,25)));
  return count;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('Verified ' + verifySource(realpathSync(process.cwd()),process.argv.includes('--distribution')) + ' source files');
}
