import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { request } from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { toolFrame, readToolFrame } from '../http/native-tool-frame.mjs';

const fail = (code, status = 503) => { throw Object.assign(new Error(code), { code, status }); };

export function assertManagedToolPrivacy(filename, stat = lstatSync(filename)) {
  if (process.platform !== 'win32') {
    if ((stat.mode & 0o077) !== 0) fail('native_executor_config_invalid');
    return;
  }
  const root = process.env.SystemRoot ?? 'C:\\Windows';
  // No privileges are granted or changed. Read just this descriptor,
  // recognizing the worker identity and the two Windows system principals.
  const script = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';" +
    "$acl=Get-Acl -LiteralPath $env:EREMITE_MANAGED_VERIFY_PATH;" +
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
    "$allowed=@($sid,'S-1-5-18','S-1-5-32-544');" +
    "if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowed){exit 2};" +
    "foreach($entry in $acl.Access){if($entry.AccessControlType -eq 'Allow' -and " +
    "$entry.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -notin $allowed){exit 2}};exit 0";
  const result = spawnSync(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 10000, windowsHide: true, stdio: 'ignore',
      env: { SystemRoot: root, WINDIR: root, EREMITE_MANAGED_VERIFY_PATH: filename } });
  if (result.status !== 0) fail('native_executor_config_invalid');
}

export function readManagedToolFile(filename, maximum, { secret = false } = {}) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.startsWith('\\\\')) fail('native_executor_config_invalid');
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum || realpathSync(filename) !== filename) fail('native_executor_config_invalid');
    if (secret) assertManagedToolPrivacy(filename, stat);
    return readFileSync(filename);
  } catch { fail('native_executor_config_invalid'); }
}

export function readManagedToolSettings(filename, { worker = false } = {}) {
  let settings;
  try { settings = JSON.parse(readManagedToolFile(filename, 4096, { secret: true })); }
  catch { fail('native_executor_config_invalid'); }
  const required = worker ? ['certificate', 'key', 'origin', 'privateKey', 'scratch'] : ['certificate', 'key', 'origin'];
  if (!settings || Object.keys(settings).sort().join(',') !== required.join(',') ||
      typeof settings.key !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(settings.key) ||
      typeof settings.origin !== 'string' || !/^https:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/u.test(settings.origin))
    fail('native_executor_config_invalid');
  const origin = new URL(settings.origin);
  if (origin.origin !== settings.origin || Number(origin.port) < 1024) fail('native_executor_config_invalid');
  return Object.freeze(settings);
}

export function loadManagedNativeTools(filename, { dataRoot, artifactRoot }) {
  if (filename === undefined) return undefined;
  const privatePlacement = file => {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail('native_executor_config_invalid');
    for (const root of [dataRoot, artifactRoot]) {
      const relative = path.relative(root, file);
      if (!relative || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        fail('native_executor_config_invalid');
      }
    }
  };
  privatePlacement(filename);
  const { origin, key, certificate } = readManagedToolSettings(filename);
  privatePlacement(certificate);
  const ca = readManagedToolFile(certificate, 64 * 1024);
  let serverIdentity;
  try { serverIdentity = new X509Certificate(ca); }
  catch { fail('native_executor_config_invalid'); }
  if (serverIdentity.checkIP('127.0.0.1') !== '127.0.0.1') fail('native_executor_config_invalid');
  async function send(route, signal, { body, headers = {} } = {}) {
    let response;
    try {
      response = await new Promise((resolve, reject) => {
        const outgoing = request(origin + route, { method: body ? 'POST' : 'GET', signal, ca, agent: false,
          minVersion: 'TLSv1.2', rejectUnauthorized: true,
          checkServerIdentity(_name, peer) {
            if (!serverIdentity.raw.equals(peer.raw)) return new Error('native_executor_identity_invalid');
          },
          headers: { ...headers, Authorization: 'Bearer ' + key },
        }, resolve);
        outgoing.once('error', reject);
        if (body) void pipeline(body, outgoing, { signal }).catch(reject);
        else outgoing.end();
      });
    } catch { fail('native_executor_unavailable'); }
    if (response.statusCode === 200) return new Response(Readable.toWeb(response), { headers: response.headers });
    response.destroy();
    fail(response.statusCode === 409 ? 'native_tool_busy' : 'native_executor_unavailable', response.statusCode === 409 ? 409 : 503);
  }
  return {
    async availability(requestSignal) {
      const deadline = AbortSignal.any([requestSignal, AbortSignal.timeout(35000)]);
      const response = await send('/availability', deadline);
      const size = Number(response.headers.get('content-length'));
      if (!Number.isInteger(size) || size < 1 || size > 8192) {
        await response.body?.cancel();
        fail('native_executor_invalid_response');
      }
      return response.json();
    },
    async run({ id, plan, readSource, publish, signal }) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
      const delegated = { ...plan, sources: plan.sources.map(({ originalName, mimeType, sha256, byteSize }) =>
        ({ originalName, mimeType, sha256, byteSize })) };
      const frame = toolFrame({ id, plan: delegated }, plan.sources);
      const stream = Readable.from(frame.bytes(source => readSource(source, deadline)));
      let output;
      try {
        const result = await send('/execute', deadline, { body: stream, headers: {
          'Content-Type': 'application/octet-stream', 'Content-Length': String(frame.byteLength),
        } });
        output = await readToolFrame(result, deadline);
        const metadata = output.header;
        if (!metadata || Object.keys(metadata).sort().join(',') !== 'outputs,supplier') fail('native_executor_invalid_response');
        return await publish({ ...metadata, runId: id }, output);
      } finally { output?.close(); stream.destroy(); }
    },
  };
}
