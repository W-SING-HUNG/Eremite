import { aiSourceKey, type AISource } from '@/modules/ai/chat-contracts';

/** Presentation only: retain every receipt; never rewrite the message's sources. */
export function askSourceGroups(sources: readonly AISource[]) {
  const groups = new Map<string, { key: string; source: AISource; entries: AISource[] }>();
  for (const source of sources) {
    const key = source.entity === 'content' && source.fileVersionId
      ? JSON.stringify([source.module, source.entity, source.id, source.fileVersionId])
      : aiSourceKey(source);
    const group = groups.get(key);
    if (group) {
      group.entries.push(source);
      // Prefer a receipt's fixed-version link over the context navigation link.
      if (!group.source.document && source.document) group.source = source;
    } else groups.set(key, { key, source, entries: [source] });
  }
  return [...groups.values()];
}
