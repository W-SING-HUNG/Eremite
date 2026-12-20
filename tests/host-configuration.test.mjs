import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadWorkspaceAiProviders } from '../cloud/ai/credentials.mjs';
import { createNativeEngine } from '../cloud/sync/native-tools.mjs';
import { createPrivateDirectory, privateRoot } from '../scripts/private-directory.mjs';

const parent = realpathSync(tmpdir());
const root = mkdtempSync(path.join(parent, 'h'));
const service = { dataRoot: path.join(root, 'data'), artifactRoot: path.join(root, 'artifact') };
const denied = { code: 'cloud_ai_credentials_invalid' };
const unavailable = { code: 'native_short_workspace_unavailable', status: 503 };
const secrets = path.join(root, 'private');
const file = path.join(secrets, 'provider.json');
const provider = { workspaceId: randomUUID(), model: 'sample', baseURL: 'https://model.example.org/v1', apiKey: randomUUID() };
const json = workspaces => JSON.stringify({ formatVersion: 1, workspaces });
const load = () => loadWorkspaceAiProviders(file, service);

try {
  for (const dir of Object.values(service)) mkdirSync(dir);
  createPrivateDirectory(secrets);
  assert.equal(loadWorkspaceAiProviders(undefined, service), null);
  assert.throws(() => loadWorkspaceAiProviders('relative', service), denied);
  for (const dir of Object.values(service)) {
    const inside = path.join(dir, 'provider.json');
    writeFileSync(inside, json([provider]), { mode: 0o600 });
    assert.throws(() => loadWorkspaceAiProviders(inside, service), denied);
  }
  if (process.platform === 'win32') {
    writeFileSync(file, '\ufeff' + json([provider]));
    const lookup = load();
    assert.equal(lookup(provider.workspaceId).model, provider.model);
    assert.equal(lookup(randomUUID()), null);
    for (const invalid of [json([provider, provider]), json([{ ...provider, baseURL: 'http://localhost' }]), 'x'.repeat(65537)]) {
      writeFileSync(file, invalid);
      assert.throws(load, denied);
    }
    writeFileSync(file, json([provider]));
    const alias = path.join(root, 'alias');
    linkSync(file, alias);
    assert.throws(load, denied);
    rmSync(alias);
    // Grant read permission only on this disposable file containing a generated value.
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [file, '/grant', '*S-1-1-0:R'], {
      windowsHide: true, stdio: 'ignore',
    });
    assert.throws(load, denied);
    const long = path.join(root, 'a'.repeat(90));
    mkdirSync(long);
    const junction = path.join(root, 'junction');
    symlinkSync(long, junction, 'junction');
    for (const opts of [{ scratch: junction }, { scratch: long, shortRoot: long }, { scratch: long, shortRoot: junction }]) {
      const engine = createNativeEngine(opts);
      await assert.rejects(engine.prepare(), unavailable);
      await engine.close();
    }
    rmSync(junction);
    assert.deepEqual(readdirSync(long), []);
    const short = root;
    if (short.length + 2 <= 47) {
      for (const length of [47, 48, 100]) {
        const primary = path.join(short, 'p'.repeat(length - short.length - 1));
        mkdirSync(primary);
        const engine = createNativeEngine({ scratch: primary, shortRoot: short });
        const effective = primary.length > 47 ? short : primary;
        const folders = () => readdirSync(effective).filter(name => name.startsWith('ert-'));
        try {
          await Promise.all([engine.prepare(), engine.prepare()]);
          assert.equal(folders().length, 1);
          const child = path.join(effective, folders()[0]);
          assert.ok(child.length <= 58);
          assert.equal(privateRoot(child).verified, true);
        } finally { await engine.close(); }
        assert.deepEqual(folders(), []);
        assert.deepEqual(readdirSync(primary), []);
      }
    } else {
      console.log('Path boundary cases need a shorter test TEMP directory');
    }
  } else {
    writeFileSync(file, json([provider]), { mode: 0o644 });
    assert.throws(load, denied);
  }
  const invalid = createNativeEngine({ scratch: 'relative' });
  await assert.rejects(invalid.prepare(), unavailable);
  await invalid.close();
  const help = execFileSync(process.execPath, ['scripts/cloud-review.mjs', 'start', '--help'], { windowsHide: true });
  assert.match(help.toString(), /npm run dev/u);
  console.log('Host configuration and workspace isolation passed on ' + process.platform);
} finally {
  rmSync(root, { recursive: true, maxRetries: 3 });
}
