import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OllamaModelClient } from './layer1-models';

const TRYON_URL = 'http://tryon.test';
const request = { messages: [{ role: 'user' as const, content: 'chào' }], fallbackText: 'luật' };

describe('OllamaModelClient while CatVTON renders', () => {
  let health: () => Promise<Response>;
  const chatCalls: string[] = [];

  beforeEach(() => {
    chatCalls.length = 0;
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      if (url === `${TRYON_URL}/health`) return health();
      if (url.endsWith('/api/chat')) chatCalls.push(url);
      return Response.json({
        models: [],
        message: { role: 'assistant', content: 'live' },
        done: true,
      });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const client = () =>
    new OllamaModelClient({ baseUrl: 'http://ollama.test', aiTryonServiceUrl: TRYON_URL });

  it.each([
    ['a job is active', async () => Response.json({ activeGpuJobs: 1 })],
    [
      'the probe times out',
      async () => {
        throw new DOMException('slow', 'TimeoutError');
      },
    ],
  ])('never loads the model when %s', async (_name, probe) => {
    health = probe;
    const ollama = client();

    expect(await ollama.chat(request)).toMatchObject({ usedFallback: true, content: 'luật' });
    await expect(ollama.chat({ ...request, allowFallback: false })).rejects.toThrow(
      'CATVTON_GPU_BUSY',
    );
    // More streams than queue slots: a lease leaked on the busy path would hang here
    for (let i = 0; i < 5; i += 1) {
      const deltas: string[] = [];
      for await (const chunk of ollama.chatStream(request)) deltas.push(chunk.delta);
      expect(deltas).toEqual(['luật']);
    }
    expect((await ollama.warmUpModel('qwen3.5:4b')).warmed).toBe(false);

    expect(chatCalls).toEqual([]);
    expect(ollama.getCircuitBreaker().getState()).toBe('CLOSED');
  });

  it.each([
    ['the GPU is idle', async () => Response.json({ activeGpuJobs: 0 })],
    [
      'ai-tryon is down',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('answers live when %s', async (_name, probe) => {
    health = probe;
    expect(await client().chat(request)).toMatchObject({ usedFallback: false, content: 'live' });
    expect(chatCalls).toHaveLength(1);
  });
});
