import { createReplica } from './replica.mjs';

/** One IDB read/write transaction atomically publishes projection, outbox and cursor. */
export async function createIndexedReplicaStore({ indexedDB = globalThis.indexedDB, databaseName = 'eremite-unified-replicas-v1' } = {}) {
  if (!indexedDB?.open) throw Object.assign(new Error('replica_storage_unavailable'), { code: 'replica_storage_unavailable' });
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    let blocked = false;
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains('partitions')) request.result.createObjectStore('partitions'); };
    request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
    request.onerror = () => reject(request.error);
    request.onblocked = () => { blocked = true; reject(Object.assign(new Error('replica_storage_upgrade_blocked'), { code: 'replica_storage_upgrade_blocked' })); };
  });
  database.onversionchange = () => database.close();
  const transact = (partition, update, mode) => new Promise((resolve, reject) => {
    let transaction;
    try { transaction = database.transaction('partitions', mode, { durability: 'strict' }); }
    catch { try { transaction = database.transaction('partitions', mode); } catch (error) { reject(error); return; } }
    const records = transaction.objectStore('partitions');
    let result; let failure;
    const request = records.get(partition);
    request.onsuccess = () => {
      try {
        result = update(structuredClone(request.result ?? null));
        if (result && typeof result.then === 'function') throw Object.assign(new Error('replica_async_transaction_forbidden'), { code: 'replica_async_transaction_forbidden' });
        if (mode === 'readwrite') records.put(result, partition);
      } catch (error) { failure = error; transaction.abort(); }
    };
    transaction.oncomplete = () => resolve(structuredClone(result));
    transaction.onabort = () => reject(failure ?? transaction.error ?? Object.assign(new Error('replica_storage_aborted'), { code: 'replica_storage_aborted' }));
    transaction.onerror = () => { failure ??= transaction.error; };
  });
  return Object.freeze({
    read: partition => transact(partition, value => value, 'readonly'),
    transact: (partition, update) => transact(partition, update, 'readwrite'),
    close: () => database.close(),
  });
}

export async function createIndexedReplica(options) {
  const store = options.store ?? await createIndexedReplicaStore(options);
  return createReplica({ ...options, store });
}
