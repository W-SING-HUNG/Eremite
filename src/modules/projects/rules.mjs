import { normalizeKey } from '../../platform/shared/normalization-rules.mjs';

/** @param {{name:string,description?:string}} input @param {(code:'invalid_name'|'invalid_description')=>never} fail */
export function validateProjectValues(input, fail) {
  if (typeof input.name !== 'string') return fail('invalid_name');
  const name = input.name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (input.description !== undefined && typeof input.description !== 'string') return fail('invalid_description');
  const description = input.description?.trim() ?? '';
  if (name.length < 1 || name.length > 120) return fail('invalid_name');
  if (description.length > 2000) return fail('invalid_description');
  return { name, nameKey: normalizeKey(name), description };
}

/** @param {string} value @param {(code:'invalid_name')=>never} fail */
export function cleanFolderName(value, fail) {
  if (typeof value !== 'string') return fail('invalid_name');
  const name = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (name.length < 1 || name.length > 255 || /[\u0000-\u001f/\\]/u.test(name) || name === '.' || name === '..') return fail('invalid_name');
  return name;
}
