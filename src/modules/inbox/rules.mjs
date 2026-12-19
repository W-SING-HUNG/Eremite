/** @param {{title:string,url:string}} input */
export function normalizeLinkInput(input) {
  const url = new URL(input.url).toString();
  return { title: input.title.trim() || url, url };
}

/** @param {{title:string,status:string}} input @param {(code:'invalid_metadata')=>never} fail */
export function validateContentMetadata(input, fail) {
  if (typeof input.title !== 'string') return fail('invalid_metadata');
  const title = input.title.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (!title || title.length > 500 || !['inbox', 'processed', 'archived'].includes(input.status)) return fail('invalid_metadata');
  return title;
}

/** @param {string} current @param {string} next */
export function isAllowedMetadataStatusTransition(current, next) {
  if (current === 'inbox') return next === 'inbox';
  return next === 'processed' || next === 'archived';
}

/** Batches are small and checked before their owner callbacks perform writes.
 * @param {{id:string,expectedRevision:number}[]} items
 * @param {(item:{id:string,expectedRevision:number})=>unknown} apply
 * @param {(code:'invalid_items')=>never} fail
 */
export function applyInboxBatch(items, apply, fail) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100 ||
      items.some(item => !item || typeof item.id !== 'string' || !item.id || !Number.isSafeInteger(item.expectedRevision) || item.expectedRevision < 1) ||
      new Set(items.map(item => item.id)).size !== items.length) return fail('invalid_items');
  for (const item of items) apply(item);
  return { count: items.length };
}
