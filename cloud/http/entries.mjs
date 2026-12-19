import { databaseToolEntries } from './database-tool-entries.mjs';
import { coreEntries } from './core-entries.mjs';
import { syncEntries } from './sync-entries.mjs';
import { fileEntries } from './file-entries.mjs';
import { findWebEntry, webEntries } from '../web/page.mjs';
import { p2Entries, p2WebEntries } from './p2-entries.mjs';
// A bounded inventory: every enabled path declares identity, CSRF and request fields.
export const entries = Object.freeze([
    { method: 'GET', path: '/api/session', identity: true, csrf: false, fields: [] },
    { method: 'POST', path: '/api/auth/login', identity: false, csrf: false, fields: ['login', 'password'] },
    { method: 'POST', path: '/api/auth/challenge', identity: false, csrf: false, fields: ['challengeToken', 'totp', 'recoveryCode', 'emailCode'] },
    { method: 'POST', path: '/api/auth/enrollment', identity: false, csrf: false, fields: ['enrollmentToken'] },
    { method: 'POST', path: '/api/auth/enrollment/complete', identity: false, csrf: false, fields: ['enrollmentToken', 'totp', 'recoveryAcknowledged'] },
    { method: 'POST', path: '/api/auth/logout', identity: true, csrf: true, fields: [] },
    { method: 'POST', path: '/api/auth/logout-all', identity: true, csrf: true, fields: [] },
    ...coreEntries,
    ...syncEntries,
    ...fileEntries,
    { method: 'POST', path: '/api/account/export/prepare', identity: true, csrf: true, recent: true, kind: 'workspace-export', operation: 'prepare', fields: ['confirmed'] },
    { method: 'GET', path: '/api/account/export/archive', identity: true, csrf: false, recent: true, kind: 'workspace-export', operation: 'archive', fields: [] },
    { method: 'GET', path: '/account/export', identity: false, csrf: false, kind: 'export-web', asset: 'export-page', fields: [] },
    { method: 'GET', path: '/assets/export.js', identity: false, csrf: false, kind: 'export-web', asset: 'export-script', fields: [] },
    { method: 'POST', path: '/hooks/mail/resend', identity: false, csrf: false, kind: 'mail-ops', operation: 'feedback', fields: [] },
    { method: 'POST', path: '/api/_ops/mail/drain', identity: false, csrf: false, kind: 'mail-ops', operation: 'drain', fields: ['limit'] },
    { method: 'GET', path: '/api/support/tickets', identity: true, csrf: false, kind: 'support', operation: 'own', fields: [] },
    { method: 'POST', path: '/api/support/tickets', identity: true, csrf: true, kind: 'support', operation: 'submit', fields: ['subject','body'] },
    { method: 'GET', path: '/api/admin/support', identity: true, csrf: false, kind: 'support', operation: 'overview', fields: [] },
    { method: 'POST', path: '/api/admin/support/open', identity: true, csrf: true, recent: true, kind: 'support', operation: 'opened', fields: ['id'] },
    { method: 'POST', path: '/api/admin/support/resolve', identity: true, csrf: true, recent: true, kind: 'support', operation: 'resolved', fields: ['id','reply'] },
    ...databaseToolEntries,
    { method: 'POST', path: '/api/workspace/native-tools', identity: true, csrf: true, fields: [], kind: 'native-tool', body: 'json' },
    { method: 'POST', path: '/api/workspace/native-tools/publish', identity: true, csrf: true, fields: [], kind: 'native-tool', body: 'binary' },
    { method: 'GET', path: '/api/workspace/host-tools', identity: true, csrf: false, fields: [], kind: 'native-tool', executor: 'host' },
    { method: 'POST', path: '/api/workspace/host-tools', identity: true, csrf: true, fields: [], kind: 'native-tool', executor: 'host' },
    { method: 'GET', path: '/api/workspace/ai', identity: true, csrf: false, fields: [], kind: 'workspace-ai' },
    { method: 'POST', path: '/api/workspace/ai', identity: true, csrf: true, fields: [], kind: 'workspace-ai' },
    ...webEntries,
    ...p2Entries,
    ...p2WebEntries,
].map(entry => Object.freeze({ ...entry, fields: Object.freeze(entry.fields) })));
export const frameworkEntries = Object.freeze([
    Object.freeze({ method: 'GET/HEAD', path: '/healthz', identity: false, policy: 'minimal public liveness; no database fields' }),
    Object.freeze({ method: 'POST/PUT/PATCH/DELETE/OPTIONS', path: '/healthz', identity: false, policy: 'capability_disabled before body' }),
    Object.freeze({ method: 'GET/HEAD', path: '/_next/static/<build-resource>', identity: false, policy: 'framework versioned static source only; never business response caching' }),
    Object.freeze({ method: '*', path: '/_next/image', identity: false, policy: 'optimizer disabled by config; real artifact HTTP rejection gate' }),
    Object.freeze({ method: '*', path: 'unregistered app entry', identity: false, policy: 'capability_disabled before identity/body/business allocation' })
]);
export function findEntry(method, pathname) {
    return entries.find(entry => entry.method === method && entry.path === pathname) ?? findWebEntry(method, pathname);
}
