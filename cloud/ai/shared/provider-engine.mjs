
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { fetch as networkFetch } from "undici";
/** Generic OpenAI-compatible adapter. It contains no Sub2API-specific logic. */
export function createOpenAICompatibleAIProvider(config, options = {}) {
    const provider = createOpenAICompatible({
        name: "eremiteOpenAICompatible",
        baseURL: config.baseURL,
        apiKey: config.apiKey,
        supportsStructuredOutputs: true,
        // Apply at the SDK transport boundary, including text, probe and streaming.
        // Even same-origin redirects can move a credential to a different API path.
        fetch: (url, init) => {
            if (options.fetch)
                return options.fetch(url, { ...init, redirect: 'error' });
            // The SDK's JSON transport supplies a URL and standard fetch options.
            // Undici uses independent Request/Response declarations for those options.
            if (typeof url !== 'string' && !(url instanceof URL))
                throw new Error('ai_provider_url_required');
            return networkFetch(url, { ...init, redirect: 'error' });
        },
    });
    return Object.freeze({
        id: "openai-compatible",
        modelId: config.model,
        languageModel: provider(config.model),
    });
}
