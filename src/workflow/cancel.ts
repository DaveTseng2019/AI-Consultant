import type { AIProvider } from '../../shared/types';
import { host } from '../host';

export const WORKFLOW_CANCELLED = 'Workflow cancelled by user';

let workflowAborted = false;
const inFlight = new Set<AIProvider>();
const abortListeners = new Set<(reason: Error) => void>();

export function resetCancelState(): void {
  workflowAborted = false;
  inFlight.clear();
}

export function markInFlight(provider: AIProvider): void {
  inFlight.add(provider);
}

export function clearInFlight(provider: AIProvider): void {
  inFlight.delete(provider);
}

export function getInFlightProviders(): AIProvider[] {
  return [...inFlight];
}

export function abortWorkflow(): void {
  workflowAborted = true;
  const reason = new Error(WORKFLOW_CANCELLED);
  for (const listener of [...abortListeners]) listener(reason);
}

export function checkAborted(): void {
  if (workflowAborted) throw new Error(WORKFLOW_CANCELLED);
}

export function onWorkflowAbort(listener: (reason: Error) => void): () => void {
  abortListeners.add(listener);
  return () => abortListeners.delete(listener);
}

export async function stopProvider(provider: AIProvider): Promise<boolean> {
  try {
    await host.provider.stop(provider);
    return true;
  } catch {
    return false;
  }
}

/** Take the answer the user can already see, instead of waiting for the detectors to confirm it. */
export async function finishProviderResponse(provider: AIProvider): Promise<void> {
  await host.provider.eval(
    provider,
    "window.__MAC_ENGINE__ && typeof window.__MAC_ENGINE__.finish === 'function' && window.__MAC_ENGINE__.finish();",
  ).catch(() => undefined);
}

/** Read an answer that landed after the step already failed. '' when the page has nothing new. */
export async function takeLateProviderResponse(provider: AIProvider): Promise<string> {
  try {
    const raw = await host.provider.evalWithCallback(
      provider,
      "window.__MAC_ENGINE__ && typeof window.__MAC_ENGINE__.takeLate === 'function' ? window.__MAC_ENGINE__.takeLate() : ''",
    );
    // WebView2 hands back the result JSON-encoded once; the answer itself is a plain string.
    const text = JSON.parse(raw) as unknown;
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}
