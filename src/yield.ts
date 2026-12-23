/**
 * Lets queued messages through before continuing. Nested `setTimeout(0)` calls are clamped to
 * 4 ms, a message is not. The timer remains for environments without `MessageChannel`.
 */
export function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0);
      return;
    }
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
