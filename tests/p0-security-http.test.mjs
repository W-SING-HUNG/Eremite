import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest, createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { acquireProductionLease } from '../scripts/build-snapshot.mjs';

const commands = process.argv.includes('--dev-only') ? ['dev'] : process.argv.includes('--start-only') ? ['start'] : ['dev', 'start'];
const temporary = await mkdtemp(path.join(tmpdir(), 'eremite-p0-http-'));
const nextEnv = await readFile('next-env.d.ts');
try {
  for (const command of commands) {
    const reservation = createServer();
    await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const baseURL = `http://127.0.0.1:${port}`;
    const directory = path.join(temporary, command);
    const env = { ...process.env, EREMITE_DATA_DIR: directory, EREMITE_HTTP_PORT: '1', PORT: '1', HOSTNAME: '0.0.0.0', NEXT_TELEMETRY_DISABLED: '1' };
    for (const key of Object.keys(env)) if (key.startsWith('EREMITE_AI_') || ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'].includes(key)) delete env[key];
    // Explicit empties prevent Next's dotenv loader from restoring a real
    // checkout-local Provider after inherited credentials have been removed.
    Object.assign(env, { EREMITE_AI_BASE_URL: '', EREMITE_AI_API_KEY: '', EREMITE_AI_MODEL: '', OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' });
    const server = spawn(process.execPath, ['scripts/run-next.mjs', command, '-p', String(port)], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-15000); });
    const exited = once(server, 'exit');
    const sql = statement => {
      const database = new DatabaseSync(path.join(directory, 'app.sqlite'), { readOnly: true });
      try { return database.prepare(statement).get(); } finally { database.close(); }
    };
    const fetchLocal = async (pathname, init = {}) => {
      // Node fetch can replace an explicit Host. Use raw HTTP so spoofed Host
      // tests actually put the hostile authority on the wire.
      const input = new Request(`${baseURL}${pathname}`, init);
      const body = input.body ? Buffer.from(await input.arrayBuffer()) : undefined;
      return new Promise((resolve, reject) => {
        const request = httpRequest(input.url, { method: input.method, headers: Object.fromEntries(input.headers), signal: init.signal }, response => {
          const headers = new Headers();
          for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
          resolve(new Response(Readable.toWeb(response), { status: response.statusCode, headers }));
        });
        request.once('error', reject); request.end(body);
      });
    };
    const actionForm = (html, password) => {
      const id = /name="(\$ACTION_ID_[^"]+)"/u.exec(html)?.[1];
      assert.ok(id, 'real HTML form must expose the server action');
      const form = new FormData(); form.set(id, ''); form.set('password', password); return form;
    };
    try {
      const deadline = Date.now() + 180000;
      let ready = false;
      while (Date.now() < deadline && server.exitCode === null) {
        if (!/Ready in /u.test(output)) { await new Promise(resolve => setTimeout(resolve, 300)); continue; }
        try { if ((await fetchLocal('/setup', { signal: AbortSignal.timeout(2000) })).status === 200) { ready = true; break; } } catch { /* startup */ }
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      assert.ok(ready, output);
      console.log(`${command}: ready; inspecting listener and first-setup boundary.`);
      const listener = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction Stop | ForEach-Object { $ancestor = $_.OwningProcess; for ($i=0; $i -lt 8 -and $ancestor -ne ${server.pid} -and $ancestor -gt 0; $i++) { $ancestor = (Get-CimInstance Win32_Process -Filter "ProcessId=$ancestor" -ErrorAction Stop).ParentProcessId }; [pscustomobject]@{ LocalAddress=$_.LocalAddress; OwnFixture=($ancestor -eq ${server.pid}) } } | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true });
      assert.equal(listener.status, 0, listener.stderr);
      const parsed = JSON.parse(listener.stdout.trim());
      for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
        assert.equal(entry.LocalAddress, '127.0.0.1');
        assert.equal(entry.OwnFixture, true, 'never send mutations to an unrelated listener');
      }
      for (const args of [['--hostname', '0.0.0.0'], ['--hostname=::'], ['-H0.0.0.0'], ['--host', '0.0.0.0'], ['-p', String(port), '--port', '1']]) {
        const denied = spawnSync(process.execPath, ['scripts/run-next.mjs', command, ...args], { env, encoding: 'utf8', windowsHide: true });
        assert.notEqual(denied.status, 0); assert.equal(denied.stdout, '', 'rejected before Next starts');
      }
      const initial = await fetchLocal('/setup');
      const setupHtml = await initial.text();
      const invalidHeaders = [
        { host: `evil.invalid:${port}`, origin: `http://evil.invalid:${port}` },
        { host: '127.0.0.1:99999' },
        { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'x-forwarded-host': '127.0.0.1:1', 'x-forwarded-port': '1' },
        { origin: 'http://evil.invalid', 'x-forwarded-host': 'evil.invalid' },
        { origin: baseURL.replace('http:', 'https:'), 'x-forwarded-proto': 'https' },
        { 'x-forwarded-port': '1' }, { forwarded: 'host=evil.invalid;proto=https' },
        { 'x-forwarded-host': `evil.invalid:${port}` }, { origin: 'null' }, { origin: '' },
      ];
      for (const headers of invalidHeaders) {
        const response = await fetchLocal('/setup', { method: 'POST', headers: { origin: baseURL, ...headers }, body: actionForm(setupHtml, 'fictional-setup-password') });
        assert.equal(response.status, 403, JSON.stringify(headers));
      }
      const noOrigin = await fetchLocal('/setup', { method: 'POST', body: actionForm(setupHtml, 'fictional-setup-password') });
      assert.equal(noOrigin.status, 403);
      assert.equal(sql("SELECT count(*) AS n FROM app_settings WHERE key='auth.password'").n, 0);
      assert.equal((await fetchLocal('/setup', { headers: { host: `evil.invalid:${port}` } })).status, 403, 'DNS rebinding read denied');
      assert.equal((await fetchLocal('/setup', { headers: { host: `localhost:${port}` } })).status, 200);
      const created = await fetchLocal('/setup', { method: 'POST', headers: { origin: baseURL }, body: actionForm(setupHtml, 'fictional-setup-password') });
      assert.equal(created.status, 303, await created.clone().text());
      let cookie = created.headers.getSetCookie().find(value => value.startsWith('eremite_session='))?.split(';')[0];
      assert.ok(cookie);
      assert.equal(sql("SELECT count(*) AS n FROM app_settings WHERE key='auth.password'").n, 1);
      assert.equal((await fetchLocal('/inbox', { headers: { cookie } })).status, 200);
      assert.equal((await fetchLocal('/inbox')).status, 307);
      assert.equal((await fetchLocal('/_next/image', { headers: { cookie } })).status, 404, 'the unused image optimizer stays disabled in Local compatibility');
      const loginHtml = await (await fetchLocal('/login')).text();
      const badLogin = await fetchLocal('/login', { method: 'POST', headers: { origin: baseURL }, body: actionForm(loginHtml, 'fictional-wrong-password') });
      assert.equal(badLogin.status, 303); assert.match(badLogin.headers.get('location'), /incorrect-password/u);
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
        const loggedIn = await fetchLocal('/login', { method: 'POST', headers: { host, origin: `http://${host}` }, body: actionForm(loginHtml, 'fictional-setup-password') });
        assert.equal(loggedIn.status, 303);
        cookie = loggedIn.headers.getSetCookie().find(value => value.startsWith('eremite_session='))?.split(';')[0];
        assert.ok(cookie);
      }
      console.log(`${command}: setup/login PASS; checking uploads without body bytes.`);
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        assert.equal((await fetchLocal('/api/settings/ai', { headers: { cookie, host } })).status, 200);
        assert.equal((await fetchLocal('/api/settings/ai', { method: 'POST', headers: { cookie, host, origin: `http://${host}`, 'content-type': 'application/json' }, body: '{"action":"revert"}' })).status, 200);
      }
      for (const headers of invalidHeaders) {
        assert.equal((await fetchLocal('/api/settings/ai', { method: 'POST', headers: { cookie, origin: baseURL, ...headers }, body: '{}' })).status, 403);
        for (const [method, pathname] of [['POST', '/uploads/files'], ['PUT', '/uploads/files/missing']]) {
          await rejectBeforeBody(method, pathname, { host: `127.0.0.1:${port}`, origin: baseURL, cookie, ...headers });
        }
      }
      assert.equal(sql('SELECT count(*) AS n FROM content_items').n, 0, 'no invalid upload created content');
      const size = command === 'start' ? 511 * 1024 * 1024 : 11 * 1024 * 1024;
      const upload = await uploadBody('POST', '/uploads/files', size, { cookie, origin: baseURL, 'x-eremite-file-name': 'fictional-p0.bin' });
      assert.equal(upload.status, 201, upload.body);
      const contentId = JSON.parse(upload.body).contentId;
      await assertDownload(contentId, size, upload.sha256);
      const version = sql(`SELECT fa.current_version_id AS id FROM file_assets fa JOIN content_items ci ON ci.file_asset_id=fa.id WHERE ci.id='${contentId}'`).id;
      const replacement = await uploadBody('PUT', `/uploads/files/${contentId}`, 11 * 1024 * 1024, { cookie, origin: baseURL, 'x-eremite-file-name': 'fictional-replacement.bin', 'if-match': `"${version}"`, 'idempotency-key': 'fictional-p0-replacement' });
      assert.equal(replacement.status, 200, replacement.body);
      await assertDownload(contentId, 11 * 1024 * 1024, replacement.sha256);
      assert.doesNotMatch(output, /Request body exceeded/u, 'no global buffer-limit workaround');
      const inboxHtml = await (await fetchLocal('/inbox', { headers: { cookie } })).text();
      const logoutForm = [...inboxHtml.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gu)].map(match => match[0]).find(form => form.includes('退出'));
      assert.ok(logoutForm, 'real logout form');
      assert.equal((await fetchLocal('/inbox', { method: 'POST', headers: { cookie, origin: baseURL }, body: actionForm(logoutForm, '') })).status, 303);
      assert.equal((await fetchLocal('/inbox', { headers: { cookie } })).status, 307, 'logout invalidates the actual session');
      console.log(`${command} PASS: actual listener=127.0.0.1; setup/login/localhost; forged headers/trusted-port; rejected uploads before sending any body; HTTP upload ${size} bytes + replacement 11534336 bytes with download SHA-256.`);

      async function assertDownload(id, size, sha256) {
        const response = await fetchLocal(`/files/${id}/download`, { headers: { cookie } });
        assert.equal(response.status, 200);
        let bytes = 0; const hash = createHash('sha256');
        for await (const chunk of response.body) { bytes += chunk.length; hash.update(chunk); }
        assert.equal(bytes, size); assert.equal(hash.digest('hex'), sha256);
      }
      async function rejectBeforeBody(method, pathname, headers) {
        await new Promise((resolve, reject) => {
          const request = httpRequest(`${baseURL}${pathname}`, { method, headers: { ...headers, 'content-length': String(512 * 1024 * 1024) } });
          request.setTimeout(60000, () => request.destroy(new Error('server waited for forbidden body')));
          request.once('error', reject);
          request.once('response', response => {
            try { assert.equal(response.statusCode, 403); } catch (error) { request.destroy(); reject(error); return; }
            response.resume(); response.once('end', () => { request.destroy(); resolve(); });
          });
          request.flushHeaders(); // Deliberately never send a single body byte.
        });
      }
      async function uploadBody(method, pathname, size, headers) {
        const hash = createHash('sha256');
        const request = httpRequest(`${baseURL}${pathname}`, { method, headers: { ...headers, 'content-type': 'application/octet-stream', 'content-length': String(size), 'x-eremite-file-size': String(size) } });
        const result = new Promise((resolve, reject) => {
          request.once('error', reject);
          request.once('response', response => { let body = ''; response.on('data', chunk => { body += chunk; }); response.once('end', () => resolve({ status: response.statusCode, body })); });
        });
        const chunk = Buffer.alloc(1024 * 1024, 0x53);
        for (let bytes = 0; bytes < size; bytes += chunk.length) {
          const next = chunk.subarray(0, Math.min(chunk.length, size - bytes)); hash.update(next);
          if (!request.write(next)) await once(request, 'drain');
        }
        request.end(); return { ...await result, sha256: hash.digest('hex') };
      }
    } finally {
      if (server.exitCode === null) {
        if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else server.kill();
      }
      await exited;
      // Recover only through the existing lease API after taskkill has waited
      // for our complete process tree. Its PID/legacy-server checks still apply.
      if (command === 'start') acquireProductionLease(process.cwd(), 'start').release();
    }
  }
} finally {
  await writeFile('next-env.d.ts', nextEnv);
  await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
