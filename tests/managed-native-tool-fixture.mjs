import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { loadManagedNativeTools } from '../cloud/runtime/managed-native-tools.mjs';
import { startManagedNativeWorker } from '../scripts/managed-native-tool-worker.mjs';
import { createPrivateReviewDirectory } from '../scripts/cloud-review.mjs';

export function createToolCertificate(directory, label) {
  const openssl = ['C:/Program Files/Git/mingw64/bin/openssl.exe', 'D:/Program Files/Git/mingw64/bin/openssl.exe'].find(existsSync);
  assert.ok(openssl, 'approved local OpenSSL is required');
  const certificate = path.join(directory, label + '.crt'), privateKey = path.join(directory, label + '.key');
  const result = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', privateKey, '-out', certificate, '-subj', '/CN=Eremite managed tools test',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { timeout: 15000, windowsHide: true, stdio: 'ignore' });
  assert.equal(result.status, 0, 'disposable loopback TLS identity created');
  return { certificate, privateKey };
}

export async function managedToolFixture(directory, { dataRoot, artifactRoot }) {
  const toolRoot = process.env.EREMITE_TOOL_WORKSPACE_DIR;
  assert.ok(toolRoot && path.isAbsolute(toolRoot) && path.basename(toolRoot) === 'tool', 'explicit isolated Tools directory required');
  const scratch = path.join(toolRoot, 'm' + randomBytes(2).toString('hex'));
  createPrivateReviewDirectory(scratch);
  directory = path.join(directory, 'managed-private');
  createPrivateReviewDirectory(directory);
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.listen(0, '127.0.0.1', resolve); probe.once('error', reject); });
  const origin = `https://127.0.0.1:${probe.address().port}`;
  await new Promise(resolve => probe.close(resolve));
  const tls = createToolCertificate(directory, 'managed-worker');
  const key = randomBytes(32).toString('base64url');
  const workerSettings = path.join(directory, 'managed-worker.json'), hostSettings = path.join(directory, 'managed-host.json');
  writeFileSync(workerSettings, JSON.stringify({ ...tls, key, origin, scratch }), { mode: 0o600, flag: 'wx' });
  writeFileSync(hostSettings, JSON.stringify({ certificate: tls.certificate, key, origin }), { mode: 0o600, flag: 'wx' });
  const executor = loadManagedNativeTools(hostSettings, { dataRoot, artifactRoot });
  const close = await startManagedNativeWorker(workerSettings);
  return { executor, close, origin, certificate: tls.certificate, wrongPin() {
    const wrong = createToolCertificate(directory, 'wrong-worker');
    const file = path.join(directory, 'managed-wrong-pin.json');
    writeFileSync(file, JSON.stringify({ certificate: wrong.certificate, key, origin }), { mode: 0o600, flag: 'wx' });
    return loadManagedNativeTools(file, { dataRoot, artifactRoot });
  } };
}
