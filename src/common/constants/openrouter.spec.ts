import {
  OPENROUTER_DEFAULT_CHAT_MODEL,
  resolveOpenRouterModel,
  withResolvedOpenRouterModels,
} from './openrouter';

describe('resolveOpenRouterModel', () => {
  it('maps retired Gemini 2.5 Flash to 3.5 Flash Lite', () => {
    expect(resolveOpenRouterModel('google/gemini-2.5-flash')).toBe(
      'google/gemini-3.5-flash-lite',
    );
  });

  it('keeps current models unchanged', () => {
    expect(resolveOpenRouterModel('google/gemini-3.5-flash-lite')).toBe(
      'google/gemini-3.5-flash-lite',
    );
    expect(resolveOpenRouterModel('deepseek/deepseek-chat')).toBe(
      'deepseek/deepseek-chat',
    );
  });

  it('falls back when empty', () => {
    expect(resolveOpenRouterModel('')).toBe(OPENROUTER_DEFAULT_CHAT_MODEL);
    expect(resolveOpenRouterModel(null)).toBe(OPENROUTER_DEFAULT_CHAT_MODEL);
  });
});

describe('withResolvedOpenRouterModels', () => {
  it('rewrites model and models list, dropping duplicates', () => {
    const resolved = withResolvedOpenRouterModels({
      model: 'google/gemini-2.5-flash',
      models: [
        'google/gemini-2.5-flash',
        'google/gemini-3.5-flash-lite',
        'openai/gpt-4o',
      ],
      max_tokens: 100,
    });
    expect(resolved.model).toBe('google/gemini-3.5-flash-lite');
    expect(resolved.models).toEqual([
      'google/gemini-3.5-flash-lite',
      'openai/gpt-4o',
    ]);
    expect(resolved.max_tokens).toBe(100);
  });
});
