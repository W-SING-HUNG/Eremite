import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the published repository checks independent of the proposed changes.
// Only verified objects from the checkout can supply the baseline.
const revision = '15507d9d37df4ce13787d8a39dd6b3a20f4b929e';
const baseline = {
  'scripts/check-public-exposure.mjs': '352ad5577b46de87e39a41047f4a5a9ca609d980ee02a716ec6ce81289a0db3d',
  'scripts/public-bytes.mjs': 'fe81577d81f9fed326aa7b221d3413c72622e94bba2383ca9d984096716bacb9',
  'tests/public-exposure.test.mjs': '68b5e135cb7d95f0e14eea90548b1dad6dd743f50de899b0b613114d6d0f6aad',
  'tests/public-bytes.test.mjs': '9d07fd0376237eb121e57cb15919fe66eaf9a3821098303a1cfacadfca48babc',
  '.githooks/pre-commit': '0f889ea55bb1601ba9e7d7336beba2d10bdc29d159aed370faeaeef4410f5d42',
  '.githooks/commit-msg': '2f206725fa4d8005b51d9936e66e751f9798581e2dbd814d8e43e3c80154050d',
};

export function checkBaseline(args, regression = false) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(path.join(parent, 'eremite-policy-'));
  try {
    for (const [name, digest] of Object.entries(baseline)) {
      if (!regression && !name.startsWith('scripts/')) continue;
      const bytes = execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', revision + ':' + name], {
        windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Repository policy integrity failure');
      const file = path.join(root, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: 'wx', mode: name.startsWith('.githooks/') ? 0o700 : 0o600 });
    }
    const scripts = regression ? ['tests/public-exposure.test.mjs', 'tests/public-bytes.test.mjs'] : ['scripts/check-public-exposure.mjs'];
    for (const name of scripts) {
      execFileSync(process.execPath, [path.join(root, name), ...args], { stdio: 'inherit', windowsHide: true });
    }
  } finally {
    if (path.dirname(root) !== parent || realpathSync(root) !== root) throw Error('Unexpected policy directory');
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--regression') throw Error('Expected --regression');
  checkBaseline([], true);
}
