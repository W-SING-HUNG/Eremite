import { createHash, randomBytes } from 'node:crypto';
import { createWorkspaceArchive } from '../export/workspace.mjs';
import { recordCompletedExport } from '../identity/account-export.mjs';
import { registerReadLease } from '../identity/read-leases.mjs';
import { assertRestoredAccessReady } from '../identity/restoration.mjs';
import { readBoundedJson, securityHeaders } from './security.mjs';

const downloads = new WeakMap();
const ticketCookie = '__Host-eremite_export';
const ticketLifetime = 90;
const archiveLifetime = 30 * 60 * 1000;
const fail = (code, status) => { throw Object.assign(new Error(code), { code, status }); };
const digest = value => createHash('sha256').update(value).digest('hex');
const cookie = (token, age) => `${ticketCookie}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;

function downloadState(database) {
  let state = downloads.get(database);
  if (!state) downloads.set(database, state = { pending: new Map(), active: new Set() });
  return state;
}

export async function handleWorkspaceExport(request, entry, host, context) {
  if (new URL(request.url).searchParams.size) fail('invalid_request', 400);
  assertRestoredAccessReady(host.database, host.state.keyring);
  const { pending, active } = downloadState(host.database);
  if (entry.operation === 'prepare') {
    const confirmation = await readBoundedJson(request, { maxBytes: 1024, timeoutMs: 5000 });
    if (!confirmation || Object.keys(confirmation).length !== 1 || confirmation.confirmed !== true) fail('invalid_request', 400);
    host.identity.requireRecent(context);
    const now = Date.now();
    for (const [scope, grant] of pending) if (grant.expires <= now) pending.delete(scope);
    if (active.has(context.workspaceId) || (!pending.has(context.workspaceId) && pending.size >= 256)) fail('workspace_export_busy', 429);
    const token = randomBytes(32).toString('base64url');
    pending.set(context.workspaceId, { digest: digest(token), session: context.sessionId, expires: now + ticketLifetime * 1000 });
    return Response.json({ ready: true }, { headers: securityHeaders({ 'Set-Cookie': cookie(token, ticketLifetime) }) });
  }

  if (request.headers.get('sec-fetch-site') !== 'same-origin') fail('cloud_origin_rejected', 403);
  const matches = (request.headers.get('cookie') ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(ticketCookie + '='));
  const token = matches.length === 1 ? matches[0].slice(ticketCookie.length + 1) : '';
  const grant = pending.get(context.workspaceId);
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token) || !grant || grant.expires <= Date.now() || grant.session !== context.sessionId || digest(token) !== grant.digest) {
    fail('workspace_export_ticket_invalid', 403);
  }
  if (active.size >= 2 || active.has(context.workspaceId)) fail('workspace_export_busy', 429);
  host.identity.requireRecent(context);
  pending.delete(context.workspaceId);
  const cancellation = new AbortController();
  const archive = createWorkspaceArchive(host, context, cancellation.signal, account => recordCompletedExport(host, context, account));
  active.add(context.workspaceId);
  let closed = false;
  let unregister = () => {};
  let timeout;
  function stop() {
    if (closed) return;
    closed = true;
    cancellation.abort();
    unregister();
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', abort);
    return archive.return().finally(() => active.delete(context.workspaceId));
  }
  let output;
  function abort() {
    if (closed) return;
    output.error(new Error('workspace_export_interrupted'));
    void stop()?.catch(() => {});
  }
  const body = new ReadableStream({
    start(controller) { output = controller; },
    async pull(controller) {
      if (closed) return;
      try {
        host.identity.assertContext(context);
        const next = await archive.next();
        if (closed) return;
        host.identity.assertContext(context);
        if (next.done) {
          controller.close();
          await stop();
        } else controller.enqueue(next.value);
      } catch {
        abort();
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 });
  unregister = registerReadLease(host.database, context, abort);
  timeout = setTimeout(abort, archiveLifetime);
  timeout.unref();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();

  const date = new Date().toISOString().slice(0, 10);
  const headers = securityHeaders({
    'Content-Type': 'application/x-tar',
    'Content-Disposition': `attachment; filename="Eremite-${date}.tar"`,
    'Set-Cookie': cookie('', 0),
  });
  headers.set('Cache-Control', 'private, no-store, no-transform');
  return new Response(body, { headers });
}
