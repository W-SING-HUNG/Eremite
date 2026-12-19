import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fail = message => { throw new Error(message); };
const sha = /^[a-f0-9]{64}$/u;
function regular(filename, maximum) {
  if (!path.isAbsolute(filename) || realpathSync(filename) !== filename) fail('A canonical release file is required.');
  const info = lstatSync(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximum) fail('Unexpected release file.');
  return info.size;
}

export function verifyReleaseManifest(manifestBytes, signature, keyFile, expectedKeySha256) {
  regular(keyFile, 4096);
  const key = readFileSync(keyFile);
  if (expectedKeySha256 && createHash('sha256').update(key).digest('hex') !== expectedKeySha256.toLowerCase()) fail('The trusted signing key differs.');
  const publicKey = createPublicKey(key);
  if (publicKey.asymmetricKeyType !== 'ed25519' || signature.length !== 64 || !verify(null, manifestBytes, publicKey, signature)) fail('The release signature could not be verified.');
  const release = JSON.parse(manifestBytes);
  const expected = ['archiveBytes','archiveSha256','artifactSha256','channel','expiresAt','predecessorArtifact','schema','sequence','version'];
  if (!release || Object.keys(release).sort().join(',') !== expected.join(',') || release.schema !== 1 || release.channel !== 'windows-x64-review' ||
    !Number.isInteger(release.sequence) || release.sequence < 1 || release.sequence > 999999999 ||
    !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/u.test(release.version) || !Number.isSafeInteger(release.archiveBytes) || release.archiveBytes < 1 ||
    ![release.archiveSha256, release.artifactSha256, release.predecessorArtifact].every(value => typeof value === 'string' && sha.test(value)) ||
    release.predecessorArtifact === release.artifactSha256 || !Number.isSafeInteger(release.expiresAt) || release.expiresAt <= Date.now()) {
    fail('The release description is invalid or expired.');
  }
  if (release.archiveBytes > 1024 * 1024 * 1024) fail('The release archive exceeds the size limit.');
  return release;
}

export async function verifyReleaseArchive(release, archiveFile) {
  if (regular(archiveFile, 1024 * 1024 * 1024) !== release.archiveBytes) fail('The archive length differs from the signed release.');
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(archiveFile)) digest.update(bytes);
  if (digest.digest('hex') !== release.archiveSha256) fail('The archive digest differs from the signed release.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [manifest, signature, key, archive, keySha] = process.argv.slice(2);
  regular(manifest, 8192);
  regular(signature, 64);
  const release = verifyReleaseManifest(readFileSync(manifest), readFileSync(signature), key, keySha);
  await verifyReleaseArchive(release, archive);
  console.log(JSON.stringify(release));
}
