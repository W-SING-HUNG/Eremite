import { parseXml } from '@rgrove/parse-xml';
import { openDocumentZip } from './document-zip.mjs';
import { exceedsImageDimensionLimits, readImageDimensions } from './image-metadata-rules.mjs';

const W = new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const drawNamespaces = new Set(['http://schemas.openxmlformats.org/drawingml/2006/main','http://purl.oclc.org/ooxml/drawingml/main']);
const relationshipNamespaces = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships','http://purl.oclc.org/ooxml/officeDocument/relationships']);
const drawingPositionNamespaces = new Set(['http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing','http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing']);
const compatibility = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const vml = 'urn:schemas-microsoft-com:vml';
const fail = code => { throw new Error(code); };
const elements = node => (node?.children ?? []).filter(child => child.type === 'element');
const w = (node, local) => Boolean(node && W.has(node.ns) && node.local === local);
const children = (node, local) => elements(node).filter(child => w(child, local));
const child = (node, local) => children(node, local)[0];
const attr = (node, local) => {
  for (const [key, value] of Object.entries(node?.attributes ?? {})) {
    const [prefix, name] = key.split(':');
    if (name === local && W.has(node.namespaces[prefix])) return value;
  }
};
const value = (node, local) => attr(child(node, local), 'val');
const on = node => node ? !['0', 'false', 'off'].includes(attr(node, 'val') ?? '1') : undefined;

const boundedInteger = (input, maximum, minimum = 0) => /^(?:0|-?[1-9][0-9]{0,11})$/u.test(input ?? '') &&
  Number(input) >= minimum && Number(input) <= maximum ? Number(input) : undefined;

function descendant(node, match) {
  if (match(node)) return node;
  for (const entry of elements(node)) {
    const found = descendant(entry, match);
    if (found) return found;
  }
}

function rasterPicture(node, legacy) {
  const reference = descendant(node, entry => legacy ? entry.ns === vml && entry.local === 'imagedata' :
    drawNamespaces.has(entry.ns) && entry.local === 'blip');
  const id = Object.entries(reference?.attributes ?? {}).find(([key]) => {
    const [prefix, local] = key.split(':');
    return local === (legacy ? 'id' : 'embed') && relationshipNamespaces.has(reference.namespaces[prefix]);
  })?.[1];
  if (!id) return null;
  const frame = elements(node).find(entry => drawingPositionNamespaces.has(entry.ns) && ['inline','anchor'].includes(entry.local));
  const properties = elements(frame).find(entry => drawingPositionNamespaces.has(entry.ns) && entry.local === 'docPr');
  const alt = properties?.attributes.descr?.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 240);
  const extent = elements(frame).find(entry => drawingPositionNamespaces.has(entry.ns) && entry.local === 'extent');
  const width = boundedInteger(extent?.attributes.cx, 32 * 914400, 9525);
  return { imageId: id, ...(alt ? { alt } : {}), ...(width ? { displayWidth: Math.min(1600, Math.round(width / 9525)) } : {}) };
}

function compatibleDrawingBranch(node) {
  return elements(node).find(entry => entry.ns === compatibility && entry.local === 'Choice' &&
    entry.attributes.Requires?.trim().split(/\s+/u).every(prefix => {
      const uri = entry.namespaces[prefix];
      return W.has(uri) || drawNamespaces.has(uri) || drawingPositionNamespaces.has(uri);
    })) ?? elements(node).find(entry => entry.ns === compatibility && entry.local === 'Fallback');
}

export function decodeDocumentXml(bytes) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0x3c && bytes[1] === 0) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[1] === 0x3c) encoding = 'utf-16be';
  let text;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch { fail('unsupported_encoding'); }
  const declaration = /^\s*<\?xml\s[^?]*encoding\s*=\s*["']([^"']+)["']/iu.exec(text)?.[1].toLowerCase();
  if (declaration && !(encoding === 'utf-8' ? declaration === 'utf-8' : declaration === 'utf-16' || declaration === encoding)) fail('unsupported_encoding');
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) fail('corrupted');
  return text;
}

function xml(bytes, budget) {
  let document;
  try { document = parseXml(decodeDocumentXml(bytes)); } catch (error) {
    if (error.message === 'unsupported_encoding') throw error;
    fail(error instanceof RangeError ? 'resource_limit' : 'corrupted');
  }
  const visit = (node, namespaces, depth) => {
    if (++budget.nodes > 100000 || depth > 64) fail('resource_limit');
    node.namespaces = { ...namespaces };
    for (const [key, val] of Object.entries(node.attributes)) {
      if (key === 'xmlns') node.namespaces[''] = val;
      else if (key.startsWith('xmlns:')) {
        const prefix = key.slice(6);
        if (prefix === 'xmlns' || prefix === 'xml' && val !== 'http://www.w3.org/XML/1998/namespace' || !val) fail('corrupted');
        node.namespaces[prefix] = val;
      }
    }
    const parts = node.name.split(':');
    if (parts.length > 2 || parts.some(part => !part)) fail('corrupted');
    node.local = parts.at(-1); node.ns = node.namespaces[parts.length === 2 ? parts[0] : ''];
    if (parts.length === 2 && !node.ns) fail('corrupted');
    const attributes = new Set();
    for (const key of Object.keys(node.attributes)) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      const split = key.split(':');
      if (split.length > 2 || split.length === 2 && !node.namespaces[split[0]]) fail('corrupted');
      const expanded = `${split.length === 2 ? node.namespaces[split[0]] : ''}:${split.at(-1)}`;
      if (attributes.has(expanded)) fail('corrupted');
      attributes.add(expanded);
    }
    for (const entry of elements(node)) visit(entry, node.namespaces, depth + 1);
  };
  const roots = elements(document);
  if (roots.length !== 1) fail('corrupted');
  visit(roots[0], { xml: 'http://www.w3.org/XML/1998/namespace' }, 1);
  return roots[0];
}

export async function extractDocx(bytes, start, maximumChars) {
  const { blocks, warnings } = await readDocxModel(await openDocumentZip(bytes));
  return windowBlocks(blocks, start, maximumChars, warnings);
}

/** A presentation-only subset. Large or unsupported documents keep the text fallback. */
export async function readDocxLayout(part) {
  const { blocks } = await readDocxModel(part, true);
  if (blocks.length > 400 || blocks.reduce((size, block) => size + block.text.length + block.runs.length * 20, 0) > 60000) return null;
  return blocks.map(({ text, ...block }) => block);
}

async function readDocxModel(part, layout = false) {
  const xmlBudget = { nodes: 0 };
  const parsePart = input => xml(input, xmlBudget);
  const contentTypes = parsePart(await part('[Content_Types].xml', 1024 * 1024));
  const rootRels = parsePart(await part('_rels/.rels', 1024 * 1024));
  if (contentTypes.ns !== TYPES || contentTypes.local !== 'Types' || rootRels.ns !== REL || rootRels.local !== 'Relationships') fail('corrupted');
  if (!elements(contentTypes).some(n => n.ns === TYPES && n.local === 'Override' && n.attributes.PartName === '/word/document.xml' && n.attributes.ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml')) fail('unsupported_format');
  const mainRels = elements(rootRels).filter(n => n.ns === REL && n.local === 'Relationship' && /\/officeDocument$/u.test(n.attributes.Type ?? ''));
  if (mainRels.length !== 1 || !['word/document.xml', '/word/document.xml'].includes(mainRels[0].attributes.Target) || mainRels[0].attributes.TargetMode === 'External') fail('corrupted');
  const document = parsePart(await part('word/document.xml', 8 * 1024 * 1024));
  if (!w(document, 'document') || children(document, 'body').length !== 1) fail('corrupted');
  const warnings = new Set(['main_body_only', 'no_layout_pagination']);
  const relBytes = await part('word/_rels/document.xml.rels', 1024 * 1024, true);
  const related = new Map();
  const rasterParts = new Map();
  if (relBytes) {
    const relationships = parsePart(relBytes);
    if (relationships.ns !== REL || relationships.local !== 'Relationships') fail('corrupted');
    const ids = new Set();
    for (const relation of elements(relationships)) {
      if (relation.ns !== REL || relation.local !== 'Relationship') fail('corrupted');
      const a = relation.attributes;
      if (!a.Id || ids.has(a.Id)) fail('corrupted'); ids.add(a.Id);
      if (a.TargetMode === 'External') { warnings.add('external_relationships_ignored'); continue; }
      const type = a.Type?.split('/').at(-1);
      if (layout && type === 'image' && /^media\/[a-zA-Z0-9._-]+\.(?:png|jpe?g)$/iu.test(a.Target ?? '')) {
        rasterParts.set(a.Id, { path: `word/${a.Target}`, mime: /\.png$/iu.test(a.Target) ? 'image/png' : 'image/jpeg' });
      }
      if (['styles', 'numbering'].includes(type)) {
        if (related.has(type) || ![`${type}.xml`, `/word/${type}.xml`].includes(a.Target)) fail('unsupported_format');
        related.set(type, `word/${type}.xml`);
      }
    }
  }
  const styles = new Map(); let stylesRoot, defaultParagraph, defaultCharacter;
  if (related.has('styles')) {
    const root = parsePart(await part(related.get('styles'), 1024 * 1024));
    stylesRoot = root;
    if (!w(root, 'styles')) fail('corrupted');
    for (const style of children(root, 'style')) {
      const id = attr(style, 'styleId');
      if (!id || styles.has(id)) fail('corrupted');
      styles.set(id, style);
      if (['1', 'true', 'on'].includes(attr(style, 'default'))) {
        if (attr(style, 'type') === 'paragraph') defaultParagraph = id;
        if (attr(style, 'type') === 'character') defaultCharacter = id;
      }
    }
  }
  const styleChain = id => {
    const seen = new Set(), chain = [];
    while (id) {
      if (seen.has(id) || seen.size >= 32) fail('corrupted'); seen.add(id);
      const style = styles.get(id); if (!style) { warnings.add('unresolved_style'); break; }
      chain.unshift(style); id = value(style, 'basedOn');
    }
    return chain;
  };
  const numbering = new Map(), abstracts = new Map();
  if (related.has('numbering')) {
    const root = parsePart(await part(related.get('numbering'), 1024 * 1024));
    if (!w(root, 'numbering')) fail('corrupted');
    for (const entry of children(root, 'abstractNum')) { const id = attr(entry, 'abstractNumId'); if (abstracts.has(id)) fail('corrupted'); abstracts.set(id, entry); }
    for (const entry of children(root, 'num')) { const id = attr(entry, 'numId'); if (numbering.has(id)) fail('corrupted'); numbering.set(id, entry); }
  }
  const blocks = []; let textChars = 0; const sections = []; const fields = [];
  function paragraph(node, location, merge) {
    const defaults = child(stylesRoot, 'docDefaults');
    const directProperties = child(node, 'pPr');
    const paragraphStyles = styleChain(value(directProperties, 'pStyle') ?? defaultParagraph);
    // Word stores section properties on the last paragraph of the section.
    // Only the main story may split a page, never a nested table cell.
    const sectionEnd = layout && location.startsWith('body/p[') && child(directProperties, 'sectPr');
    let heading, numId, alignment, pageBreak, level = '0', hidden = on(child(child(child(defaults, 'rPrDefault'), 'rPr'), 'vanish')) ?? false;
    const spacing = {}, indent = {};
    let leading;
    for (const properties of [child(child(defaults, 'pPrDefault'), 'pPr'), ...paragraphStyles.map(s => child(s, 'pPr')), directProperties].filter(Boolean)) {
      heading = value(properties, 'outlineLvl') ?? heading;
      const num = child(properties, 'numPr'); numId = value(num, 'numId') ?? numId; level = value(num, 'ilvl') ?? level;
      if (layout) {
        alignment = value(properties, 'jc') ?? alignment;
        pageBreak = on(child(properties, 'pageBreakBefore')) ?? pageBreak;
        const ind = child(properties,'ind');
        for (const [field, legacy] of [['start','left'],['end','right'],['firstLine','firstLine'],['hanging','hanging']]) {
          const points = boundedInteger(attr(ind,field) ?? attr(ind,legacy), 4320);
          if (points === undefined) continue;
          if (field === 'hanging') delete indent.firstLine;
          if (field === 'firstLine') delete indent.hanging;
          indent[field] = points;
        }
        const row = child(properties, 'spacing');
        const line = boundedInteger(attr(row,'line'), 2880, 120);
        const rule = attr(row,'lineRule') ?? 'auto';
        if (line && ['auto','exact','atLeast'].includes(rule)) leading = { line, rule };
        for (const name of ['before','after']) {
          const distance = boundedInteger(attr(child(properties, 'spacing'), name), 2880);
          if (distance !== undefined) spacing[name] = distance;
        }
      }
    }
    for (const style of paragraphStyles) hidden = on(child(child(style, 'rPr'), 'vanish')) ?? hidden;
    const fragments = [], runs = [];
    const decoration = (styles, initial = 0) => {
      let result = initial;
      for (const properties of styles.filter(Boolean)) {
        for (const [name, flag] of [['b', 1], ['i', 2], ['u', 4]]) {
          const enabled = name === 'u' ? (child(properties, 'u') ? value(properties, 'u') !== 'none' : undefined) : on(child(properties, name));
          if (enabled !== undefined) result = enabled ? result | flag : result & ~flag;
        }
      }
      return result;
    };
    const baseFlags = layout ? decoration([child(child(defaults, 'rPrDefault'), 'rPr'), ...paragraphStyles.map(s => child(s, 'rPr'))]) : 0;
    const append = (text, flags) => {
      fragments.push(text);
      if (!layout || !text) return;
      if (runs.at(-1)?.flags === flags) runs.at(-1).text += text;
      else runs.push({ text, flags });
    };
    const collect = (entry, isHidden = hidden, flags = baseFlags) => {
      if (layout && entry.ns === compatibility && entry.local === 'AlternateContent') {
        for (const sub of elements(compatibleDrawingBranch(entry))) collect(sub, isHidden, flags);
        return;
      }
      if (layout && !isHidden && !fields.includes(false) && ['drawing','pict','object'].some(name => w(entry, name))) {
        const object = w(entry, 'object');
        const picture = rasterPicture(entry, !w(entry, 'drawing'));
        if (picture && rasterParts.has(picture.imageId)) runs.push({ ...picture, ...(object ? { object: true } : {}) });
        else if (object) runs.push({ omittedObject: true });
        return;
      }
      if (['del', 'moveFrom', 'drawing', 'pict', 'object', 'txbxContent'].some(name => w(entry, name)) || entry.ns?.includes('/math')) { warnings.add('excluded_body_content'); return; }
      if (w(entry, 'r')) {
        const styles = styleChain(value(child(entry, 'rPr'), 'rStyle') ?? defaultCharacter);
        for (const style of styles) isHidden = on(child(child(style, 'rPr'), 'vanish')) ?? isHidden;
        isHidden = on(child(child(entry, 'rPr'), 'vanish')) ?? isHidden;
        if (layout) flags = decoration([...styles.map(style => child(style, 'rPr')), child(entry, 'rPr')], flags);
      }
      if (w(entry, 'fldChar')) {
        const type = attr(entry, 'fldCharType');
        if (type === 'begin') { if (fields.length >= 32) fail('resource_limit'); fields.push(false); }
        else if (type === 'separate' && fields.length) fields[fields.length - 1] = true;
        else if (type === 'end' && fields.length) fields.pop();
      }
      if (w(entry, 'instrText')) { warnings.add('field_instructions_ignored'); return; }
      if (!isHidden && !fields.includes(false)) {
        if (w(entry, 't')) append(entry.text, flags);
        else if (w(entry, 'tab')) append('\t', flags);
        else if (w(entry, 'br') && layout && attr(entry, 'type') === 'page') {
          fragments.push('\n');
          runs.push({ pageMarker: true });
        } else if (w(entry, 'br') || w(entry, 'cr')) append('\n', flags);
      } else if (isHidden) warnings.add('hidden_text_ignored');
      for (const sub of elements(entry)) collect(sub, isHidden, flags);
    };
    collect(node);
    const text = fragments.join(''); textChars += text.length;
    if (textChars > 1000000 || blocks.length >= 20000) fail('resource_limit');
    const block = { text, path: location, kind: heading !== undefined && Number(heading) < 9 ? 'heading' : 'paragraph' };
    if (block.kind === 'heading') block.headingLevel = Number(heading) + 1;
    if (numId && numId !== '0') {
      const num = numbering.get(numId), abstract = abstracts.get(value(num, 'abstractNumId'));
      const override = children(num, 'lvlOverride').find(n => attr(n, 'ilvl') === level);
      const definition = child(override, 'lvl') ?? children(abstract, 'lvl').find(n => attr(n, 'ilvl') === level);
      block.kind = 'list'; block.list = { id: numId, level: Number(level), format: value(definition, 'numFmt') ?? 'unknown', template: value(definition, 'lvlText') ?? '' };
      if (!definition) warnings.add('unresolved_numbering');
    }
    if (merge) block.merge = merge;
    if (layout) {
      block.runs = runs;
      if (['left', 'right', 'center', 'both'].includes(alignment)) block.alignment = alignment;
      if (pageBreak) block.pageBreak = true;
      if (Object.keys(spacing).length) block.spacing = spacing;
      if (Object.keys(indent).length) block.indent = indent;
      if (leading) block.leading = leading;
      if (sectionEnd) sections.push({ end: blocks.length + 1, properties: sectionEnd });
    }
    blocks.push(block);
  }
  const walk = (node, location, tableDepth = 0, merge) => {
    const counts = new Map();
    for (const sub of elements(node)) {
      const key = sub.local; counts.set(key, (counts.get(key) ?? 0) + 1);
      const next = `${location}/${key}[${counts.get(key)}]`;
      if (w(sub, 'p')) paragraph(sub, next, merge);
      else if (w(sub, 'tbl')) {
        if (tableDepth >= 8) fail('resource_limit');
        let row = 0, prior = new Map();
        for (const tr of children(sub, 'tr')) {
          let col = 0, grid = boundedInteger(value(child(tr, 'trPr'), 'gridBefore'), 128) ?? 0;
          const continued = new Map();
          row++;
          for (const tc of children(tr, 'tc')) {
            col++;
            const pr = child(tc, 'tcPr'), span = value(pr, 'gridSpan'), vertical = child(pr, 'vMerge');
            const width = boundedInteger(span, 32, 1) ?? 1;
            const start = blocks.length;
            const cellPath = `${next}/tr[${row}]/tc[${col}]`;
            walk(tc, cellPath, tableDepth + 1, span || vertical ? `gridSpan=${span ?? '1'};vMerge=${attr(vertical, 'val') ?? (vertical ? 'continue' : 'none')}` : undefined);
            if (layout && vertical && blocks[start]?.path.startsWith(cellPath + '/p[')) {
              const key = `${grid}:${width}`;
              const mode = attr(vertical, 'val') ?? 'continue';
              if (mode === 'restart') continued.set(key, blocks[start]);
              const anchor = prior.get(key);
              // Preserve content in malformed continuations. Collapse only an
              // adjacent, blank, single paragraph with the same grid span.
              if (mode === 'continue' && anchor && blocks.length === start + 1 &&
                  !blocks[start].text.trim() && !blocks[start].runs.length) {
                blocks[start].mergedContinuation = true;
                anchor.rowSpan = (anchor.rowSpan ?? 1) + 1;
                continued.set(key, anchor);
              }
            }
            grid += width;
          }
          prior = continued;
        }
      } else if (w(sub, 'sdt')) { const content = child(sub, 'sdtContent'); if (content) walk(content, `${next}/sdtContent`, tableDepth, merge); }
      else if (['ins', 'moveTo', 'customXml'].some(name => w(sub, name))) walk(sub, next, tableDepth, merge);
      else if (!w(sub, 'sectPr') && !['tcPr', 'trPr', 'tblPr', 'tblGrid'].some(name => w(sub, name))) warnings.add('excluded_body_content');
    }
  };
  const body = child(document, 'body');
  walk(body, 'body');
  if (fields.length) warnings.add('incomplete_field');
  if (layout) {
    const finalSection = children(body, 'sectPr');
    if (finalSection.length === 1) sections.push({ end: blocks.length, properties: finalSection[0] });
    let firstBlock = 0, previousPage;
    for (const { end, properties } of sections) {
      if (end <= firstBlock) continue;
      const size = child(properties,'pgSz'), margins = child(properties,'pgMar');
      const width = boundedInteger(attr(size,'w'),31680,2880) ?? previousPage?.width;
      const left = boundedInteger(attr(margins,'left'),4320) ?? previousPage?.left;
      const right = boundedInteger(attr(margins,'right'),4320) ?? previousPage?.right;
      if (width && left !== undefined && right !== undefined && width - left - right >= 1440) {
        const page = { width, left, right };
        if (sections.length === 1 && finalSection.length) blocks[0].page = page;
        else blocks[firstBlock].section = { page, continuous: value(properties,'type') === 'continuous' };
        previousPage = page;
      }
      firstBlock = end;
    }
    let budget = 96 * 1024;
    const inline = new Map();
    for (const block of blocks) {
      const resolved = [];
      for (const run of block.runs) {
        if (!run.imageId) { resolved.push(run); continue; }
        // Count repeated inserts against the serialized preview budget too.
        if (budget < 1 || !inline.has(run.imageId) && inline.size >= 8) {
          if (run.object) resolved.push({ omittedObject: true });
          continue;
        }
        if (!inline.has(run.imageId)) {
          const media = rasterParts.get(run.imageId);
          inline.set(run.imageId, null);
          try {
            const bytes = await part(media.path, Math.min(budget, 64 * 1024), true);
            const dimensions = bytes && readImageDimensions(bytes, media.mime);
            if (dimensions && !exceedsImageDimensionLimits(dimensions, { maximumDimension: 1600, maximumPixels: 1600000 })) {
              inline.set(run.imageId, { mime: media.mime, data: Buffer.from(bytes).toString('base64'), size: bytes.length, ...dimensions });
            }
          } catch (error) {
            if (!['corrupted','resource_limit','file_corrupted','file_preview_too_large'].includes(error.code ?? error.message)) throw error;
          }
        }
        const image = inline.get(run.imageId);
        if (!image || image.size > budget) {
          if (run.object) resolved.push({ omittedObject: true });
          continue;
        }
        budget -= image.size;
        const { size, ...publicImage } = image;
        const { alt, displayWidth, object } = run;
        resolved.push({ image: publicImage, ...(alt ? { alt } : {}), ...(displayWidth ? { displayWidth } : {}), ...(object ? { object } : {}) });
      }
      block.runs = resolved;
    }
  }
  return { blocks, warnings: [...warnings] };
}

export function windowBlocks(blocks, start, maximumChars, warnings) {
  if (!Number.isSafeInteger(start.unit) || start.unit < 1 || start.unit > Math.max(1, blocks.length) || !Number.isSafeInteger(start.offset) || start.offset < 0 || start.offset > (blocks[start.unit - 1]?.text.length ?? 0)) fail('invalid_cursor');
  const segments = []; let remaining = maximumChars, unit = start.unit, offset = start.offset;
  while (unit <= blocks.length) {
    const block = blocks[unit - 1];
    if (offset < block.text.length && (remaining === 0 || segments.length >= 32)) break;
    let end = Math.min(block.text.length, offset + remaining);
    if (end < block.text.length && end > offset && /[\uD800-\uDBFF]/u.test(block.text[end - 1])) end--;
    if (end === offset && offset < block.text.length) break;
    if (end > offset) {
      const { text, path, ...meta } = block;
      segments.push({ ...meta, text: text.slice(offset, end), start: { unit, offset, path }, end: { unit, offset: end, path } });
      remaining -= end - offset;
    }
    offset = end;
    if (offset < block.text.length) break;
    unit++; offset = 0;
  }
  const next = unit <= blocks.length ? { unit, offset } : null;
  return { format: 'docx', extractorVersion: 'a1.docx.1', scope: 'main_body', status: next ? 'partial' : segments.length ? 'complete' : 'empty', segments, start, next, totalUnits: blocks.length, inspectedThrough: blocks.length, warnings };
}
