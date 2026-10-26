import { afterEach, expect, test, vi } from 'vitest';
import { gemini, transcribeToken, GeminiLimitError, groqTranscribe, AudioTooShortError, cfAiTranscribe, cfAiChat } from '../src/services/ai';
import type { Env } from '../src/env';

vi.mock('../src/services/live', () => ({ notifyLive: vi.fn() }));
const env = { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'gemini-3.8-flash' } as Env;
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

test('summary retries temporary Google overload with the same model and succeeds', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: 'High demand', status: 'UNAVAILABLE' } }, { status: 503 }))
    .mockResolvedValue(Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }));
  vi.stubGlobal('fetch', send);
  const result = gemini(env, [{ text: 'Reply with ok' }]);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toEqual({ ok: true });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.every(([url]) => url.includes('/gemini-3.8-flash:generateContent'))).toBe(true);
});

test('continued Google overload stops after three attempts and retains the pause error', async () => {
  vi.useFakeTimers();
  const send = vi.fn(() => Promise.resolve(Response.json({ error: { message: 'High demand' } }, { status: 503 })));
  vi.stubGlobal('fetch', send);
  const result = gemini(env, [{ text: 'Test' }]);
  const assertion = expect(result).rejects.toBeInstanceOf(GeminiLimitError);
  await vi.runAllTimersAsync(); await assertion;
  expect(send).toHaveBeenCalledTimes(3);
});

test('quota and invalid keys are not rapidly retried', async () => {
  for (const status of [429, 403]) {
    const send = vi.fn(() => Promise.resolve(Response.json({ error: { message: 'Request refused' } }, { status })));
    vi.stubGlobal('fetch', send);
    await expect(gemini(env, [{ text: 'Test' }])).rejects.toBeInstanceOf(GeminiLimitError);
    expect(send).toHaveBeenCalledTimes(1);
  }
});

test('token creation also recovers from temporary Google capacity errors', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: 'Busy' } }, { status: 503 }))
    .mockResolvedValue(Response.json({ name: 'auth_tokens/test' }));
  vi.stubGlobal('fetch', send);
  const result = transcribeToken(env);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toMatchObject({ token: 'auth_tokens/test' });
  expect(send).toHaveBeenCalledTimes(2);
});
test('HTTP 524 origin timeout is retried and succeeds on recovery', async () => {
  vi.useFakeTimers();
  const send = vi.fn()
    .mockResolvedValueOnce(new Response('<!DOCTYPE html><html>error code: 524</html>', { status: 524, headers: { 'Content-Type': 'text/html' } }))
    .mockResolvedValue(Response.json({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }));
  vi.stubGlobal('fetch', send);
  const result = gemini(env, [{ text: 'Reply with ok' }]);
  await vi.runAllTimersAsync();
  await expect(result).resolves.toEqual({ ok: true });
  expect(send).toHaveBeenCalledTimes(2);
});

test('continued HTTP 524 timeout raises GeminiLimitError with readable timeout message', async () => {
  vi.useFakeTimers();
  const send = vi.fn(() => Promise.resolve(new Response('<!DOCTYPE html><title>Origin Time-out</title><body>error code: 524</body>', { status: 524, headers: { 'Content-Type': 'text/html' } })));
  vi.stubGlobal('fetch', send);
  const result = gemini(env, [{ text: 'Test' }]);
  const assertion = expect(result).rejects.toThrow(/timed out/i);
  await vi.runAllTimersAsync();
  await assertion;
  expect(send).toHaveBeenCalledTimes(3);
});

test('gemini-2.5-flash sets thinkingBudget: 0 to disable slow dynamic thinking', async () => {
  const env25 = { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'gemini-2.5-flash' } as Env;
  const send = vi.fn().mockResolvedValue(Response.json({ candidates: [{ content: { parts: [{ text: '{"summary":"ok"}' }] } }] }));
  vi.stubGlobal('fetch', send);
  await gemini(env25, [{ text: 'Test' }]);
  expect(send).toHaveBeenCalledTimes(1);
  const sentBody = JSON.parse(send.mock.calls[0][1].body);
  expect(sentBody.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 });
});
test('gemini-2.5-flash automatically falls back to high-quota gemini-2.5-flash-lite on 429 quota exhaustion', async () => {
  const env25 = { GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'gemini-2.5-flash' } as Env;
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { message: 'Quota exceeded for metric: GenerateRequestsPerDayPerProjectPerModel-FreeTier, limit 20', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: '{"summary":"fallback success"}' }] } }] }));
  vi.stubGlobal('fetch', send);
  const result = await gemini(env25, [{ text: 'Test' }]);
  expect(result).toEqual({ summary: 'fallback success' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0]).toContain('/gemini-2.5-flash:generateContent');
  expect(send.mock.calls[1][0]).toContain('/gemini-2.5-flash-lite:generateContent');
});


test('Groq API key routing (gsk_...) uses Groq chat completions with openai/gpt-oss-20b', async () => {
  const groqEnv = { GEMINI_API_KEY: 'gsk_test_groq_key_12345', GEMINI_MODEL: 'gemini-1.5-flash' } as Env;
  const send = vi.fn().mockResolvedValue(Response.json({
    choices: [{ message: { content: '{"summary":"Groq success","qa":{"greeting":5}}' } }],
  }));
  vi.stubGlobal('fetch', send);
  const result = await gemini(groqEnv, [{ text: 'Test prompt' }]);
  expect(result).toEqual({ summary: 'Groq success', qa: { greeting: 5 } });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe('https://api.groq.com/openai/v1/chat/completions');
  const body = JSON.parse(send.mock.calls[0][1].body);
  expect(body.model).toBe('openai/gpt-oss-20b');
  expect(body.reasoning_effort).toBe('low');
  expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer gsk_test_groq_key_12345');
});

test('Groq Whisper audio transcription sends multipart audio to Groq Whisper endpoint', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ text: 'Caller asked for doctor home visit' }));
  vi.stubGlobal('fetch', send);
  const buf = new Uint8Array([1, 2, 3, 4]).buffer;
  const transcript = await groqTranscribe('gsk_test_groq_key', buf, 'audio/mpeg');
  expect(transcript).toBe('Caller asked for doctor home visit');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
  expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer gsk_test_groq_key');
});

test('Groq Whisper audio transcription throws AudioTooShortError on HTTP 400 audio_too_short', async () => {
  const send = vi.fn().mockResolvedValue(new Response(JSON.stringify({
    error: { message: 'Audio file is too short. Minimum audio length is 0.01 seconds.', type: 'invalid_request_error', code: 'audio_too_short' }
  }), { status: 400 }));
  vi.stubGlobal('fetch', send);
  const buf = new Uint8Array([1, 2, 3, 4]).buffer;
  await expect(groqTranscribe('gsk_test_groq_key', buf, 'audio/mpeg')).rejects.toThrow(AudioTooShortError);
});

test('Cloudflare Workers AI (env.AI) is used directly when no external key is configured', async () => {
  const mockAi = {
    run: vi.fn().mockResolvedValue({ response: '{"summary":"Cloudflare Workers AI success","qa":{"greeting":5}}' }),
  };
  const cfEnv = { AI: mockAi } as unknown as Env;
  const result = await gemini(cfEnv, [{ text: 'Test prompt' }]);
  expect(result).toEqual({ summary: 'Cloudflare Workers AI success', qa: { greeting: 5 } });
  expect(mockAi.run).toHaveBeenCalledTimes(1);
  expect(mockAi.run.mock.calls[0][0]).toBe('@cf/meta/llama-3.1-8b-instruct');
});

test('cfAiTranscribe and cfAiChat invoke Cloudflare Workers AI models properly', async () => {
  const mockAi = {
    run: vi.fn()
      .mockResolvedValueOnce({ text: 'Patient needs home nurse' })
      .mockResolvedValueOnce({ response: '{"summary":"Nurse required"}' }),
  };
  const buf = new Uint8Array([5, 6, 7, 8]).buffer;
  const text = await cfAiTranscribe(mockAi, buf);
  expect(text).toBe('Patient needs home nurse');
  expect(mockAi.run.mock.calls[0][0]).toBe('@cf/openai/whisper');

  const chat = await cfAiChat(mockAi, 'System prompt', 'User question', true);
  expect(chat).toEqual({ summary: 'Nurse required' });
  expect(mockAi.run.mock.calls[1][0]).toBe('@cf/meta/llama-3.1-8b-instruct');
});

test('Groq chat falls back past retired models (404 and 400 decommissioned)', async () => {
  const groqEnv = { GEMINI_API_KEY: 'gsk_test_groq_key_99999' } as Env;
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { message: "The model 'openai/gpt-oss-20b' does not exist", code: 'model_not_found' } }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"summary":"Groq fallback success"}' } }] }));
  vi.stubGlobal('fetch', send);
  const result = await gemini(groqEnv, [{ text: 'Test prompt' }]);
  expect(result).toEqual({ summary: 'Groq fallback success' });
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(send.mock.calls[0][1].body).model).toBe('openai/gpt-oss-20b');
  expect(JSON.parse(send.mock.calls[1][1].body).model).toBe('openai/gpt-oss-120b');
});

test('Groq chat asks the key for live models when every listed model is retired', async () => {
  const gone = (m: string) => Response.json({ error: { message: `The model \`${m}\` has been decommissioned and is no longer supported.`, code: 'model_decommissioned' } }, { status: 400 });
  const send = vi.fn()
    .mockResolvedValueOnce(gone('openai/gpt-oss-20b'))
    .mockResolvedValueOnce(gone('openai/gpt-oss-120b'))
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'whisper-large-v3' }, { id: 'new-chat-model' }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }));
  vi.stubGlobal('fetch', send);
  const result = await gemini({ GEMINI_API_KEY: 'gsk_test' } as Env, [{ text: 'Test prompt' }]);
  expect(result).toEqual({ ok: true });
  expect(send.mock.calls[2][0]).toBe('https://api.groq.com/openai/v1/models');
  expect(JSON.parse(send.mock.calls[3][1].body).model).toBe('new-chat-model');
});

test('Groq chat stops on errors that are not about the model', async () => {
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: { message: 'Invalid API Key' } }, { status: 401 }));
  vi.stubGlobal('fetch', send);
  await expect(gemini({ GEMINI_API_KEY: 'gsk_bad' } as Env, [{ text: 'x' }])).rejects.toThrow(/HTTP 401/);
  expect(send).toHaveBeenCalledTimes(1);
});
