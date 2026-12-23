import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTokenMeter } from '../src/metrics';
import { yieldToMessages } from '../src/yield';

afterEach(() => vi.unstubAllGlobals());

describe('yieldToMessages', () => {
  it('lets a message that is already queued through first', async () => {
    const { port1, port2 } = new MessageChannel();
    const received = vi.fn(() => port1.close());
    port1.onmessage = received;
    port2.postMessage('abort');
    await yieldToMessages();
    expect(received).toHaveBeenCalledOnce();
  });

  it('does not use a timer when MessageChannel exists', async () => {
    const timer = vi.fn();
    vi.stubGlobal('setTimeout', timer);
    await yieldToMessages();
    expect(timer).not.toHaveBeenCalled();
  });

  it('falls back to a timer', async () => {
    const timer = vi.fn((callback: () => void) => queueMicrotask(callback));
    vi.stubGlobal('MessageChannel', undefined);
    vi.stubGlobal('setTimeout', timer);
    await yieldToMessages();
    expect(timer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 0);
  });
});

describe('createTokenMeter', () => {
  it('separates the wait for the first token from the rate after it', () => {
    let time = 1_000;
    const meter = createTokenMeter(() => time);
    meter.addPrompt(300);
    time += 500;
    meter.addOutput(1);
    time += 1_000;
    meter.addOutput(1);
    time += 1_000;
    meter.addOutput(1);
    time += 5_000; // Finishing up is not generation time.
    expect(meter.read()).toEqual({
      promptTokens: 300,
      outputTokens: 3,
      ttftMs: 500,
      tokensPerSecond: 1,
    });
  });

  it('reports no rate without enough tokens', () => {
    const meter = createTokenMeter(() => 0);
    expect(meter.read()).toMatchObject({ outputTokens: 0, ttftMs: null, tokensPerSecond: null });
    meter.addOutput(1);
    expect(meter.read()).toMatchObject({ outputTokens: 1, ttftMs: 0, tokensPerSecond: null });
  });
});
