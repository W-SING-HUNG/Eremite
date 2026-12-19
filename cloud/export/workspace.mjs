import { createHash } from 'node:crypto';
import { readExportAccount } from '../identity/account-export.mjs';
import { createCloudFiles } from '../modules/files.mjs';
import { listOwnTickets, ownTicketExportFence } from '../modules/support.mjs';
import { assertWorkspaceExportFence, readWorkspaceExportPage } from '../sync/service.mjs';
import { tarBlockBytes, tarHeader, tarPadding } from './tar.mjs';

const readme = `Eremite workspace export, format 1
Each records/*.jsonl line names a table, its stable key and a row.
The file_versions rows reference file_blobs entries by blob_id.
The originals directory contains the verified original for each referenced SHA-256.
account.json contains the owner profile and workspace settings at export start.
support/*.jsonl contains this owner's support tickets and replies.
The archive includes synced workspace history and recoverably trashed records.
Unsynced device data, credentials, providers' secrets and system operational records are outside this archive.
Use complete.json to confirm that the server finished the export.
`;

/** Read a bounded, portable stream. No export file or credentials are retained on the Host. */
export function createWorkspaceArchive(host, context, signal, onComplete) {
  const { database, identity } = host;
  const now = new Date();
  const timestamp = Math.floor(now.getTime() / 1000);
  const initial = readWorkspaceExportPage(database, context);
  const account = readExportAccount(database, identity, context);
  const supportFence = ownTicketExportFence(database, context);
  const files = createCloudFiles(host.state.runtime, context, { identity });

  function checkFence() {
    signal.throwIfAborted();
    assertWorkspaceExportFence(database, context, initial.fence);
  }
  function* textEntry(name, text) {
    const bytes = Buffer.from(text);
    yield tarHeader(name, bytes.length, timestamp);
    yield bytes;
    const padding = tarPadding(bytes.length);
    if (padding.length) yield padding;
  }
  return (async function* exportArchive() {
    yield* textEntry('readme.txt', readme);
    yield* textEntry('account.json', JSON.stringify(account, null, 2) + '\n');
    let page = initial;
    let pages = 0;
    let records = 0;
    for (;;) {
      checkFence();
      const lines = page.changes.map(({ table, key, row }) => JSON.stringify({ table, key, row }));
      yield* textEntry(`records/${String(++pages).padStart(8, '0')}.jsonl`, lines.length ? lines.join('\n') + '\n' : '');
      records += lines.length;
      if (!page.hasMore) break;
      page = readWorkspaceExportPage(database, context, initial.fence, page.continuation);
    }
    let supportCursor;
    let supportPages = 0;
    let supportTickets = 0;
    do {
      checkFence();
      const { tickets, next } = listOwnTickets(database, context, supportCursor);
      if (tickets.length) {
        yield* textEntry(`support/${String(++supportPages).padStart(8, '0')}.jsonl`, tickets.map(ticket => JSON.stringify(ticket)).join('\n') + '\n');
        supportTickets += tickets.length;
      }
      supportCursor = next;
    } while (supportCursor);
    let after = '';
    let originals = 0;
    for (;;) {
      checkFence();
      const entries = files.listExportOriginals(after);
      if (!entries.length) break;
      for (const { sha256, byteSize } of entries) {
        checkFence();
        const opened = await files.openExportOriginal(sha256);
        try {
          signal.throwIfAborted();
          opened.assertAuthorized();
          const digest = createHash('sha256');
          yield tarHeader('originals/' + sha256, byteSize, timestamp);
          let offset = 0;
          while (offset < byteSize) {
            signal.throwIfAborted();
            const buffer = Buffer.alloc(Math.min(65536, byteSize - offset));
            const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, offset);
            signal.throwIfAborted();
            if (!bytesRead) throw new Error('workspace_export_integrity');
            offset += bytesRead;
            const bytes = buffer.subarray(0, bytesRead);
            digest.update(bytes);
            yield bytes;
          }
          if (digest.digest('hex') !== sha256) throw new Error('workspace_export_integrity');
          const padding = tarPadding(byteSize);
          if (padding.length) yield padding;
          after = sha256;
          originals++;
        } finally { await opened.release(); }
      }
    }
    checkFence();
    if (ownTicketExportFence(database, context) !== supportFence) throw new Error('workspace_export_interrupted');
    onComplete?.(account);
    yield* textEntry('complete.json', JSON.stringify({ format: 1, asOf: now.toISOString(), records, originals, supportTickets }) + '\n');
    yield Buffer.alloc(tarBlockBytes * 2);
  })();
}
