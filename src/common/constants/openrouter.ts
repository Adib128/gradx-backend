/** Default max output tokens for OpenRouter chat completions.
 * Without this, some models request ~65535 and fail with 402 when
 * remaining credits cannot cover that ceiling.
 */
export const OPENROUTER_MAX_OUTPUT_TOKENS = 8192;

/**
 * OpenRouter model ids that no longer have providers. Map them to the
 * Google-recommended replacement so stale .env / plan rows keep working.
 * See https://openrouter.ai/google/gemini-2.5-flash (retired 1 Dec 2026).
 */
export const OPENROUTER_RETIRED_MODEL_REPLACEMENTS: Readonly<
  Record<string, string>
> = {
  'google/gemini-2.5-flash': 'google/gemini-3.5-flash-lite',
  'google/gemini-2.5-flash-preview': 'google/gemini-3.5-flash-lite',
  'google/gemini-2.5-flash-preview-05-20': 'google/gemini-3.5-flash-lite',
  'google/gemini-2.5-flash-preview-09-2025': 'google/gemini-3.5-flash-lite',
};

/** Default chat model when OPENROUTER_MODEL is missing or empty. */
export const OPENROUTER_DEFAULT_CHAT_MODEL = 'google/gemini-3.5-flash-lite';

/** Rewrite a retired OpenRouter model id; pass-through for everything else. */
export function resolveOpenRouterModel(
  model: string | null | undefined,
  fallback = OPENROUTER_DEFAULT_CHAT_MODEL,
): string {
  const trimmed = String(model ?? '').trim();
  if (!trimmed) return fallback;
  return OPENROUTER_RETIRED_MODEL_REPLACEMENTS[trimmed] ?? trimmed;
}

/** Remap primary `model` and OpenRouter `models` fallback list in one place. */
export function withResolvedOpenRouterModels<T extends object>(params: T): T {
  const row = params as {
    model?: unknown;
    models?: unknown;
  };
  const next: T & { model?: string; models?: string[] } = { ...params };
  if (typeof row.model === 'string') {
    next.model = resolveOpenRouterModel(row.model);
  }
  if (Array.isArray(row.models)) {
    const seen = new Set<string>();
    next.models = row.models
      .map((item) =>
        typeof item === 'string' ? resolveOpenRouterModel(item) : '',
      )
      .filter((id) => {
        if (!id || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
  }
  return next;
}
