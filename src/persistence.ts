/**
 * Asks the browser to keep the model when it runs out of space. Firefox shows a prompt, so only
 * call it after the visitor asked for the model. Exists only on the page, not in workers.
 */
export async function requestPersistence(): Promise<boolean | null> {
  try {
    return (await navigator.storage.persisted()) || (await navigator.storage.persist());
  } catch {
    return null;
  }
}
