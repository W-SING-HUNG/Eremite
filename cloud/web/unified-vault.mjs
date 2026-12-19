import { createIndexedReplicaStore } from './unified-indexed.mjs';

const text = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const dataKey = bytes => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
async function legacyKey(phrase, salt) {
  const secret = await crypto.subtle.importKey('raw', text.encode(phrase), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt }, secret, 256));
}

/** Encryption occurs outside IDB transactions; CAS publishes a complete encrypted state. */
export async function openVault({ accountId, workspaceId, deviceId, phrase, accountKey, allowCreate = false }) {
  const manual = typeof phrase === 'string' && phrase.length >= 12 && phrase.length <= 256;
  if (!accountKey && !manual) throw new Error('vault_passphrase_length');
  const raw = await createIndexedReplicaStore({ databaseName: 'eremite-encrypted-replicas-v1' });
  const identity = JSON.stringify([location.origin, accountId, workspaceId, deviceId]);
  const slot = 'key:' + identity;
  let key;
  const seal = async (value, name) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(name) }, key, text.encode(JSON.stringify(value)));
    return { iv, bytes, revision: crypto.randomUUID() };
  };
  const unseal = async (value, name) => value === null ? null :
    JSON.parse(decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: value.iv, additionalData: text.encode(name) }, key, value.bytes)));

  // A random data key encrypts originals and outbox partitions. Changing
  // the password only replaces its authenticated envelope, never the data.
  const aad = text.encode('eremite.vault-wrap.v2:' + identity);
  const wrap = async (secret, wrappingKey) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, wrappingKey, secret);
    return { iv, bytes };
  };
  const unwrap = async (record, wrappingKey) => new Uint8Array(await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: record.iv, additionalData: aad,
  }, wrappingKey, record.bytes));
  let secret;
  try {
    const existing = await raw.read(slot);
    const entered = manual && !existing?.salt
      ? await globalThis.EremiteDevice.offlineKey(phrase, { accountId, workspaceId }) : null;
    const wrappingKey = accountKey ?? entered;
    if (!existing) {
      if (!allowCreate || !wrappingKey) throw new Error('vault_missing');
      secret = crypto.getRandomValues(new Uint8Array(32));
      key = await dataKey(secret);
      const marker = { ...await seal(identity, slot), wrapped: await wrap(secret, wrappingKey) };
      const stored = await raw.transact(slot, current => current ?? marker);
      if (stored.revision !== marker.revision) key = await dataKey(await unwrap(stored.wrapped, wrappingKey));
      if (await unseal(stored, slot) !== identity) throw new Error('vault_unlock_failed');
    } else {
      if (existing.salt && !manual) throw new Error('vault_legacy');
      secret = existing.salt ? await legacyKey(phrase, existing.salt) : await unwrap(existing.wrapped, entered ?? accountKey);
      key = await dataKey(secret);
      if (await unseal(existing, slot) !== identity) throw new Error('vault_unlock_failed');
      // Only a verified online sign-in plus successful old-key decryption
      // can promote an envelope. A stale tab cannot overwrite another update.
      if (manual && accountKey) {
        const next = { ...await seal(identity, slot), wrapped: await wrap(secret, accountKey) };
        const saved = await raw.transact(slot, current => current?.revision === existing.revision ? next : current);
        if (saved?.revision !== next.revision) throw new Error('vault_write_busy');
      }
    }
  } catch (error) {
    raw.close();
    if (['vault_legacy', 'vault_write_busy', 'vault_missing'].includes(error.message)) throw error;
    throw new Error('vault_unlock_failed');
  } finally { secret?.fill(0); }
  const fileSlot = localId => 'original:' + identity + ':' + localId;
  function originalAdditionalData(localId) { return text.encode(fileSlot(localId)); }
  return Object.freeze({
    async putOriginal(localId, buffer) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: originalAdditionalData(localId) }, key, buffer);
      await raw.transact(fileSlot(localId), current => {
        if (current !== null) throw new Error('vault_original_exists');
        return { iv, bytes };
      });
    },
    async readOriginal(localId) {
      const record = await raw.read(fileSlot(localId));
      if (!record) throw new Error('vault_original_missing');
      return crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: originalAdditionalData(localId) }, key, record.bytes);
    },
    async read(partition) {
      return unseal(await raw.read('data:' + identity + partition), 'data:' + identity + partition);
    },
    async transact(partition, update) {
      const name = 'data:' + identity + partition;
      for (let attempt = 0; attempt < 8; attempt++) {
        const before = await raw.read(name);
        const next = update(await unseal(before, name));
        if (next && typeof next.then === 'function') throw new Error('vault_async_update');
        const sealed = await seal(next, name);
        const stored = await raw.transact(name, current => current?.revision === before?.revision ? sealed : current);
        if (stored.revision === sealed.revision) return structuredClone(next);
      }
      throw new Error('vault_write_busy');
    },
    close: () => raw.close(),
  });
}
