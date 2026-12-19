import 'server-only';
import { describeDocumentForAI, readDocumentBytesForAI } from '@/modules/inbox/service';
import { readDocumentWindowFromSource } from '@/platform/files/document-reader';
import { getAIDocumentCursor, recordAIDocumentRead } from '@/modules/ai/chat-store';
import { uuidv7 } from '@/platform/shared/ids';
import type { AIDocumentGrant } from '@/modules/ai/document-contracts';
import { createDocumentReadSession as createSession } from '@/modules/ai/document-session';
export { documentGrantSchema, getContentInputSchema } from '@/modules/ai/document-session';

export function createDocumentReadSession(input: AIDocumentGrant, budget: { remaining: number; executions: number }) {
  return createSession(input,budget,{describeDocumentForAI,readDocumentBytesForAI,readDocumentWindowFromSource,getAIDocumentCursor,recordAIDocumentRead,uuidv7});
}
