import "server-only";
import { createOpenAICompatible, type OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { fetch as networkFetch } from "undici";
import type { AIProviderConfig } from "@/modules/ai/config";

export interface AILanguageModelProvider {
  readonly id: string;
  readonly modelId: string;
  readonly languageModel: LanguageModel;
}

export type AIProviderAdapterOptions = Readonly<{
  fetch?: OpenAICompatibleProviderSettings["fetch"];
}>;

/** Generic OpenAI-compatible adapter. It contains no Sub2API-specific logic. */
export function createOpenAICompatibleAIProvider(
  config: AIProviderConfig,
  options: AIProviderAdapterOptions = {},
): AILanguageModelProvider {
  const provider = createOpenAICompatible({
    name: "eremiteOpenAICompatible",
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    supportsStructuredOutputs: true,
    // Apply at the SDK transport boundary, including text, probe and streaming.
    // Even same-origin redirects can move a credential to a different API path.
    fetch: (url, init) => {
      if (options.fetch) return options.fetch(url, { ...init, redirect: 'error' });
      // The SDK's JSON transport supplies a URL and standard fetch options.
      // Undici uses independent Request/Response declarations for those options.
      if (typeof url !== 'string' && !(url instanceof URL)) throw new Error('ai_provider_url_required');
      return networkFetch(url, { ...init, redirect: 'error' } as Parameters<typeof networkFetch>[1]) as unknown as Promise<Response>;
    },
  });

  return Object.freeze({
    id: "openai-compatible",
    modelId: config.model,
    languageModel: provider(config.model),
  });
}
