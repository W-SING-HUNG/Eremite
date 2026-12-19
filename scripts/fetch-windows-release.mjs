import { get } from 'node:https';
import { createHash } from 'node:crypto';
import { createWriteStream, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { verifyReleaseManifest } from './verify-windows-release.mjs';

const [feed, destination, key, keyDigest, activeSequence, activeArtifact, allowCurrent, caPath, failedArtifact] = process.argv.slice(2);
const base = new URL(feed);
if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')) throw new Error('A canonical HTTPS update directory is required.');
if (!path.isAbsolute(destination) || realpathSync(destination) !== destination || !lstatSync(destination).isDirectory()) throw new Error('A canonical update staging directory is required.');
if (!/^[a-fA-F0-9]{64}$/u.test(keyDigest) || !/^\d{1,9}$/u.test(activeSequence) || !/^[a-f0-9]{64}$/u.test(activeArtifact)) throw new Error('The update trust or predecessor identity is invalid.');
let ca;
if (caPath && caPath !== '-') {
  if (!['localhost', '127.0.0.1'].includes(base.hostname) || realpathSync(caPath) !== caPath || !lstatSync(caPath).isFile() || lstatSync(caPath).size > 16384) throw new Error('A custom test CA is restricted to loopback.');
  ca = readFileSync(caPath);
}

const signal = AbortSignal.timeout(180_000);
function request(name, cap) {
  return new Promise((resolve, reject) => {
    const request = get(new URL(name, base), { ca, signal, agent: false, timeout: 20_000, headers: { 'Accept-Encoding': 'identity' } }, response => {
      const length = response.headers['content-length'];
      if (response.statusCode !== 200 || response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity' ||
          length !== undefined && (!/^\d{1,10}$/u.test(length) || Number(length) > cap)) {
        response.destroy();
        reject(new Error('The update server returned an unsupported response.'));
      } else resolve(response);
    });
    request.once('error', reject);
    request.once('timeout', () => request.destroy(new Error('The update transfer timed out.')));
  });
}

async function readSmall(name, maximum) {
  const response = await request(name, maximum);
  const parts = [];
  let total = 0;
  for await (const bytes of response) {
    total += bytes.length;
    if (total > maximum) throw new Error('The update metadata exceeds the size limit.');
    parts.push(bytes);
  }
  return Buffer.concat(parts, total);
}

const [manifest, signature] = await Promise.all([readSmall('release.json', 8192), readSmall('release.sig', 64)]);
const release = verifyReleaseManifest(manifest, signature, key, keyDigest);
const current = allowCurrent === 'true' && release.sequence === Number(activeSequence) && release.artifactSha256 === activeArtifact;
if (current) {
  console.log(JSON.stringify({ current: true, ...release }));
} else {
  if (release.sequence <= Number(activeSequence) || release.predecessorArtifact !== activeArtifact) throw new Error('The release is outdated or belongs to a different predecessor.');
  if (release.artifactSha256 === failedArtifact) throw new Error('This release recently failed to start and its retry is deferred.');
  const filename = 'Eremite-Windows-x64-Review.zip';
  const response = await request(filename, release.archiveBytes);
  const hash = createHash('sha256');
  let transferred = 0;
  const checkBytes = new Transform({ transform(bytes, _encoding, next) {
    transferred += bytes.length;
    if (transferred > release.archiveBytes) { next(new Error('The update archive exceeds its signed length.')); return; }
    hash.update(bytes);
    next(null, bytes);
  } });
  await pipeline(response, checkBytes, createWriteStream(path.join(destination, filename), { flags: 'wx', mode: 0o600 }), { signal });
  if (transferred !== release.archiveBytes || hash.digest('hex') !== release.archiveSha256 || Date.now() >= release.expiresAt) throw new Error('The downloaded update differs from the signed release or has expired.');
  writeFileSync(path.join(destination, 'release.json'), manifest, { flag: 'wx' });
  writeFileSync(path.join(destination, 'release.sig'), signature, { flag: 'wx' });
  console.log(JSON.stringify(release));
}
