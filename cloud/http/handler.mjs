import { handleNativeToolRequest } from './native-tool-handler.mjs';
import { handleWorkspaceAI } from '../ai/handler.mjs';
import { handleDatabaseToolRequest } from './database-tool-handler.mjs';
import { handleFileRequest } from './file-handler.mjs';
import { handleWorkspaceExport } from './export-handler.mjs';
import { handleMailRequest } from './mail-handler.mjs';
import { handleOperatorTicket, listOwnTickets, submitTicket, supportOverview } from '../modules/support.mjs';
import { randomUUID } from 'node:crypto';
import { createCoreServices } from '../modules/core.mjs';
import { parseCoreInput } from './core-entries.mjs';
import { assertSyncDevice, checkEpoch, runSyncRequest } from '../sync/service.mjs';
import { renderWeb, webAssetRejection } from '../web/page.mjs';
import { getCloudHost } from '../runtime/host.mjs';
import { findEntry } from './entries.mjs';
import { validateBoundary, readBoundedJson, securityHeaders, sessionCookie, sessionCookieName } from './security.mjs';
import { handleP2Request } from './p2-handler.mjs';
import { renderAccessWeb } from '../web/access-page.mjs';
import { renderExportWeb } from '../web/export-page.mjs';
import { registrationIntakeEnabled } from '../identity/registration.mjs';
import { accountRecoveryEnabled } from '../identity/lifecycle.mjs';
const error = (code, status = 400) => Object.assign(new Error(code), { code, status });
const sqliteBusy = failure => failure?.code==='ERR_SQLITE_ERROR' && Number.isInteger(failure.errcode) && [5,6].includes(failure.errcode&255);
async function resolveHttpSession(identity,token,request){
    const requestId=randomUUID(),deadline=performance.now()+75;
    for(let attempt=0;;attempt++){
        if(request.signal.aborted)throw error('cloud_request_aborted',400);
        try{return identity.resolveSession(token,{requestId});}
        catch(failure){
            if(!sqliteBusy(failure))throw failure;
            const remaining=deadline-performance.now();
            if(remaining<=0||attempt>=8)throw error('cloud_session_busy',503);
            // Re-read identity/membership/revocation on every attempt. This
            // yields the event loop; it never replays a product mutation.
            await new Promise((resolve,reject)=>{
                const abort=()=>{clearTimeout(timer);request.signal.removeEventListener('abort',abort);reject(error('cloud_request_aborted',400));};
                const timer=setTimeout(()=>{request.signal.removeEventListener('abort',abort);resolve();},Math.min(10,remaining));
                request.signal.addEventListener('abort',abort,{once:true});
                if(request.signal.aborted)abort();
            });
        }
    }
}
function sessionToken(request) {
    const values = (request.headers.get('cookie') ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(sessionCookieName + '='));
    if (values.length !== 1)
        throw error('unauthorized', 401);
    const token = values[0].slice(sessionCookieName.length + 1);
    if (!/^[A-Za-z0-9_-]{32,128}$/u.test(token))
        throw error('unauthorized', 401);
    return token;
}
function response(value, status = 200, extra = {}) { return Response.json(value, { status, headers: securityHeaders(extra) }); }
export async function handleCloudRequest(request) {
    try {
        const pathname = new URL(request.url).pathname;
        const entry = findEntry(request.method, pathname);
        if (!entry)
            return response({ code: 'capability_disabled' }, 403);
        const host = getCloudHost();
        const boundary = validateBoundary(request, host.http, { mutation: entry.kind !== 'mail-ops' && request.method !== 'GET' && request.method !== 'HEAD' });
        if (entry.kind === 'mail-ops') return await handleMailRequest(request, entry, host, boundary);
        const release = host.state.runtime.applicationIdentity?.sourceSha256;
        const { admissionPolicy, registrationPolicy = admissionPolicy, mailPolicy } = host.state;
        const mailTarget = mailPolicy?.deliveryTarget;
        const registrationEnabled = registrationIntakeEnabled(registrationPolicy, mailTarget);
        if (entry.kind === 'export-web') {
            if (new URL(request.url).searchParams.size) throw error('invalid_asset_query');
            const asset = renderExportWeb(entry.asset, host.state.artifactRoot, release);
            return new Response(asset.body, { headers: securityHeaders({ 'Content-Type': asset.type }) });
        }
        if (entry.kind === 'p2-web') {
            const url = new URL(request.url);
            if (url.searchParams.size > 1 || [...url.searchParams.keys()].some(key => key !== 'v')) throw error('invalid_asset_query');
            if (url.searchParams.has('v') && url.searchParams.get('v') !== release) throw error('cloud_client_stale', 409);
            // Display-only flags do not construct Identity or read SQLite. API
            // intake still validates the full policy and live security state.
            const asset = renderAccessWeb(entry.asset, host.state.artifactRoot, { release, policy: {
                applicationsEnabled: admissionPolicy?.mode === 'synthetic' && admissionPolicy?.applicationsEnabled === true && admissionPolicy?.policyVersion === 'synthetic-v1',
                registrationEnabled,
                registrationMode: registrationPolicy?.mode,
                recoveryEnabled: accountRecoveryEnabled(admissionPolicy, mailTarget),
            } });
            return new Response(request.method === 'HEAD' ? null : asset.body, { headers: securityHeaders({ 'Content-Type': asset.type }) });
        }
        if (entry.kind === 'web') {
            const url = new URL(request.url);
            const rejection = webAssetRejection(url, entry, release);
            if (rejection) throw error(rejection, rejection === 'cloud_client_stale' ? 409 : 400);
            const asset = renderWeb(entry.asset, host.state.artifactRoot, {
                release, artifactSha256: host.state.runtime.applicationIdentity?.artifactSha256, publicRelease: host.state.publicRelease,
                registrationEnabled,
            });
            return new Response(request.method === 'HEAD' ? null : asset.body, { headers: securityHeaders({ ...asset.headers, 'Content-Type': asset.type }, { workspacePreview: ['workspace','unifiedShell'].includes(entry.asset) }) });
        }
        if (request.method === 'POST' && ['core', 'file', 'database-tool', 'p2', 'sync', 'workspace-ai', 'native-tool', 'workspace-export', 'support'].includes(entry.kind) && (!/^[0-9a-f]{64}$/u.test(release ?? '') || request.headers.get('x-eremite-client-release') !== release))
            throw error('cloud_client_stale', 409);
        const ctx = entry.identity ? await resolveHttpSession(host.identity,sessionToken(request),request) : null;
        if (entry.csrf)
            host.identity.validateCsrf(ctx, request.headers.get('x-eremite-csrf'));
        if (entry.recent)
            host.identity.requireRecent(ctx);
        if (entry.kind === 'p2') return await handleP2Request(request, entry, host, ctx, boundary);
        if (entry.kind === 'workspace-ai') return await handleWorkspaceAI(request, host, ctx);
        if (entry.kind === 'workspace-export') return await handleWorkspaceExport(request, entry, host, ctx);
        if (entry.kind === 'native-tool') return await handleNativeToolRequest(request, entry, host, ctx);
        if (entry.kind === 'database-tool')
            return await handleDatabaseToolRequest(request, entry, host, ctx);
        if (entry.kind === 'file')
            return await handleFileRequest(request, host, ctx, entry);
        if (['core', 'sync', 'support'].includes(entry.kind) && request.method === 'POST')
            host.state.runtime.assertWritesAllowed();
        let body = {};
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            body = await readBoundedJson(request, { maxBytes: ['core', 'sync'].includes(entry.kind) ? 65536 : entry.kind === 'support' ? 32768 : 8192, timeoutMs: 10000 });
            if (!body || typeof body !== 'object' || Array.isArray(body) || entry.kind !== 'core' && Object.keys(body).some(field => !entry.fields.includes(field)))
                throw error('invalid_request');
        }
        if (entry.kind === 'sync')
            return response(runSyncRequest(host, ctx, request, entry, body));
        if (entry.kind === 'support') {
            const params = new URL(request.url).searchParams;
            if (params.size > 1 || params.size && (request.method !== 'GET' || !params.has('after'))) throw error('invalid_request');
            const after = params.get('after') ?? undefined;
            if (entry.operation === 'own') return response(listOwnTickets(host.database, ctx, after));
            if (entry.operation === 'overview') return response(supportOverview(host.database, ctx, after));
            if (entry.operation === 'submit') return response(submitTicket(host.database, ctx, body), 201);
            return response(handleOperatorTicket(host.database, ctx, entry.operation, body));
        }
        if (entry.kind === 'core') {
            const syncDevice = request.headers.get('x-eremite-sync-device');
            const syncEpoch = request.headers.get('x-eremite-sync-epoch');
            if (syncDevice !== null || syncEpoch !== null) {
                if (request.method !== 'GET' || syncDevice === null || syncEpoch === null) throw error('invalid_request');
                assertSyncDevice(host.database, ctx, syncDevice);
                checkEpoch(host.database, syncEpoch);
            }
            const input = parseCoreInput(entry, request.method === 'GET' ? new URL(request.url).searchParams : body, { query: request.method === 'GET' });
            if (entry.recent)
                host.identity.requireRecent(ctx); // Recheck after bounded body IO, immediately before the write.
            const services = createCoreServices(host.database, ctx);
            const result = request.method === 'GET' ? entry.run(services, input) : services.transaction(unit => { host.state.runtime.assertWritesAllowed(); return entry.run(services, unit, input); });
            if (result === null || result === undefined)
                throw error('not_found', 404);
            return response(result);
        }
        if (pathname === '/api/session')
            return response({ authenticated: true, csrfToken: host.identity.csrfToken(ctx), principal: { userId: ctx.userId, workspaceId: ctx.workspaceId },
                ...(host.state.managedNativeTools ? { workspaceTools: 'host' } : {}) });
        if (pathname === '/api/auth/login')
            return response(await host.identity.beginLogin({ ...body, ip: boundary.sourceIp, signal: request.signal }));
        if (pathname === '/api/auth/challenge') {
            const result = host.identity.completeChallenge({ ...body, ip: boundary.sourceIp });
            if (result.requiresMfaEnrollment)
                return response(result);
            return response({ authenticated: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt }, 200, { 'Set-Cookie': sessionCookie(result.sessionToken) });
        }
        if (pathname === '/api/auth/enrollment')
            return response(host.identity.beginMfaEnrollment(body));
        if (pathname === '/api/auth/enrollment/complete')
            return response(host.identity.completeMfaEnrollment(body));
        if (pathname === '/api/auth/logout' || pathname === '/api/auth/logout-all') {
            if (pathname.endsWith('logout-all'))
                host.identity.logoutAll(ctx);
            else
                host.identity.logout(ctx);
            return response({ loggedOut: true }, 200, { 'Set-Cookie': sessionCookie('', true) });
        }
        return response({ code: 'capability_disabled' }, 403);
    }
    catch (failure) {
        if(sqliteBusy(failure))failure=error('cloud_storage_busy',503);
        const status = [400, 401, 403, 404, 408, 409, 410, 413, 415, 422, 423, 429, 503, 507].includes(failure.status) ? failure.status : 500;
        const code = status === 500 ? 'cloud_request_failed' : (/^[a-z][a-z0-9_]{0,79}$/u.test(failure.code ?? '') ? failure.code : 'request_rejected');
        return response({ code }, status, status === 429 ? { 'Retry-After': String(Math.min(900, Math.max(1, Number(failure.retryAfter) || 1))) } : {});
    }
}
