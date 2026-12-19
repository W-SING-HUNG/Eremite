/** Shared owner rules. This module performs no IO and imports no Local composition. */
export class TagError extends Error {
  /** @param {'invalid_name'|'name_conflict'|'not_found'|'revision_conflict'} code */
  constructor(code) { super(code); this.name = 'TagError'; this.code = code; }
}

/** @param {string} value */
export function cleanName(value) {
  const name = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (name.length < 1 || name.length > 64) throw new TagError('invalid_name');
  return name;
}