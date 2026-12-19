import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fetch as networkFetch } from 'undici';
import { createReplica } from './replica.mjs';
import { createNativeReplicaProtection } from './native-replica-protection.mjs';

// Legacy fixtures and installed accounts never share a namespace. The
// protected data root is fixed relative to the installed slot, not user input.
export const installedReplicaRoot = path.resolve(fileURLToPath(new URL('../../../workspace-replicas/', import.meta.url)));
export const syntheticReplicaRoot = path.resolve(fileURLToPath(new URL('../../../replica-fixtures/', import.meta.url)));
const markerName = '.eremite-synthetic-replica.json';
const marker = '{"purpose":"eremite-unified-synthetic-replica","version":1}\n';
const databaseName = 'replica.sqlite';
const allowedFiles = new Set([markerName, databaseName, `${databaseName}-wal`, `${databaseName}-shm`, `${databaseName}-journal`]);
const plaintextApplicationId = 0x45525031;
const protectedApplicationId = 0x45525032;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const comparable = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);

function checkChain(target) {
  const absolute = path.resolve(target); const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!existsSync(current)) fail('replica_directory_missing');
    const info = lstatSync(current);
    if (info.isSymbolicLink() || !info.isDirectory() || comparable(realpathSync.native(current)) !== comparable(current)) fail('replica_link_forbidden');
  }
}
function inspectFiles(directory) {
  for (const name of readdirSync(directory)) {
    if (!allowedFiles.has(name)) fail('replica_foreign_directory');
    const candidate = path.join(directory, name); const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || comparable(realpathSync.native(candidate)) !== comparable(candidate)) fail('replica_link_forbidden');
  }
}
function admitDirectory(directory, installed) {
  const base = installed ? installedReplicaRoot : syntheticReplicaRoot;
  const expected = installed ? '{"purpose":"eremite-windows-replica","version":1}\n' : marker;
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) fail('replica_synthetic_path_required');
  const absolute = path.resolve(directory);
  if (comparable(path.dirname(absolute)) !== comparable(base) || !/^replica-[A-Za-z0-9-]{1,100}$/u.test(path.basename(absolute))) fail('replica_synthetic_path_required');
  if (absolute.split(/[\\/]+/u).some(part => part.toLowerCase() === 'data')) fail('replica_real_data_forbidden');
  checkChain(path.dirname(base));
  if (!existsSync(base)) mkdirSync(base);
  checkChain(base);
  if (!existsSync(absolute)) mkdirSync(absolute);
  checkChain(absolute); inspectFiles(absolute);
  const markerPath = path.join(absolute, markerName);
  if (!existsSync(markerPath)) {
    if (readdirSync(absolute).length) fail('replica_unowned_database');
    writeFileSync(markerPath, expected, { flag: 'wx', mode: 0o600 });
  }
  if (readFileSync(markerPath, 'utf8') !== expected) fail('replica_foreign_directory');
  return absolute;
}

/** Native SQLite adapter; no raw connection, arbitrary SQL or attachment API escapes. */
export function createSqliteReplicaStore({ directory, protectionKey, installedAccount = false } = {}) {
  const protectedReplica = protectionKey !== undefined;
  const applicationId = protectedReplica ? protectedApplicationId : plaintextApplicationId;
  if (installedAccount && (process.platform !== 'win32' || !protectionKey)) fail('replica_protection_required');
  const admitted = admitDirectory(directory, installedAccount); const filename = path.join(admitted, databaseName);
  const existing = existsSync(filename);
  const database = new DatabaseSync(filename, { timeout: 5000, allowExtension: false });
  try {
    checkChain(admitted); inspectFiles(admitted);
    if (existing && database.prepare('PRAGMA application_id').get().application_id !== applicationId) fail('replica_unowned_database');
    database.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    if (!existing) database.exec(`PRAGMA application_id=${applicationId};`);
    database.exec('CREATE TABLE IF NOT EXISTS replica_partitions (partition TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))) STRICT;');
  } catch (error) { database.close(); throw error; }
  let protection;
  try {
    if (protectedReplica) protection = createNativeReplicaProtection(protectionKey, 'sqlite');
  } catch (error) { database.close(); throw error; }
  let closed = false;
  const check = () => { if (closed) fail('replica_storage_closed'); checkChain(admitted); inspectFiles(admitted); };
  function read(partition) {
    if (typeof partition !== 'string' || !partition || partition.length > 4096) fail('replica_invalid_partition');
    const row = database.prepare('SELECT payload FROM replica_partitions WHERE partition=?').get(partition);
    if (!row) return null;
    const payload = JSON.parse(row.payload);
    if (!protection) return payload;
    if (typeof payload?.sealed !== 'string') fail('native_replica_integrity');
    const bytes = protection.unseal(Buffer.from(payload.sealed, 'base64'), partition);
    try { return JSON.parse(bytes.toString('utf8')); }
    finally { bytes.fill(0); }
  }
  return Object.freeze({
    async read(partition) { check(); return read(partition); },
    async transact(partition, update) {
      check();
      database.exec('BEGIN IMMEDIATE');
      try {
        const result = update(read(partition));
        if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); fail('replica_async_transaction_forbidden'); }
        const payload = JSON.stringify(result);
        if (typeof payload !== 'string') fail('replica_invalid_state');
        let stored = payload;
        if (protection) {
          const bytes = Buffer.from(payload, 'utf8');
          try { stored = JSON.stringify({ sealed: protection.seal(bytes, partition).toString('base64') }); }
          finally { bytes.fill(0); }
        }
        database.prepare('INSERT INTO replica_partitions(partition,payload) VALUES(?,?) ON CONFLICT(partition) DO UPDATE SET payload=excluded.payload').run(partition, stored);
        database.exec('COMMIT');
        return JSON.parse(payload);
      } catch (error) { if (database.isTransaction) database.exec('ROLLBACK'); throw error; }
    },
    close() { if (!closed) { database.close(); protection?.destroy(); closed = true; } },
  });
}

export function createSqliteReplica(options) {
  return createReplica({ ...options, fetchImpl: options?.fetchImpl ?? networkFetch, store: createSqliteReplicaStore(options) });
}
