import {
  BRANDON_PORTFOLIO_KNOWLEDGE,
  DEFAULT_MODEL_ID,
  detectCapabilities,
  inspectModelCache,
  SUPPORTED_MODELS,
  WebSLMWidget,
  type SLMStateSnapshot,
  type SLMStatus,
  type WebSLMWidgetHandle,
} from '../src/index';
import { describeDownloadSize, formatBytes } from '../src/models';

const EMBED_SNIPPET = `<script type="module">
  import { WebSLMWidget } from '/web-slm/web-slm.js';

  WebSLMWidget.mount({
    // Downloads the model once the page is idle.
    // Skipped for visitors with data saver on.
    // Set to false to let visitors opt in from the widget.
    preloadOnIdle: true,
  });
</script>`;

const QUESTIONS = [
  'What AWS experience does Brandon have?',
  'Tell me about Hearth',
  'Tell me about TidepoolHub',
  'What projects has he built?',
  'Is Brandon available for hire?',
  'How can I contact Brandon?',
];

const STATUS_LABEL: Record<SLMStatus, string> = {
  idle: 'Idle',
  downloading: 'Downloading',
  loading: 'Starting model',
  ready: 'Ready',
  generating: 'Generating',
  paused: 'Paused',
  error: 'Error',
  'fallback-only': 'Instant answers only',
};

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`Missing #${id}`);
  return node;
}

const statusText = byId('status', HTMLElement);
const deviceText = byId('device', HTMLElement);
const cacheText = byId('cache', HTMLElement);
const progress = byId('progress', HTMLProgressElement);
const progressText = byId('progress-text', HTMLElement);
const modelSelect = byId('model', HTMLSelectElement);
const loadButton = byId('load', HTMLButtonElement);
const pauseButton = byId('pause', HTMLButtonElement);
const clearButton = byId('clear', HTMLButtonElement);
const idleToggle = byId('idle', HTMLInputElement);
const copyButton = byId('copy', HTMLButtonElement);

let widget: WebSLMWidgetHandle;
let lastStatus: SLMStatus | null = null;

async function refreshCache(): Promise<void> {
  const modelId = modelSelect.value;
  try {
    const cache = await inspectModelCache(modelId);
    if (modelId !== modelSelect.value) return;
    if (!cache.available) cacheText.textContent = 'Cache API unavailable';
    else if (cache.files === 0) cacheText.textContent = 'Empty';
    else cacheText.textContent = `${cache.files} files, ${formatBytes(cache.bytes)}`;
  } catch (error) {
    cacheText.textContent = `Unreadable (${error instanceof Error ? error.message : String(error)})`;
  }
}

function describeProgress(state: SLMStateSnapshot): string {
  if (state.error) return state.error;
  if (state.progress) {
    const { loaded, total, percent } = state.progress;
    return `${percent.toFixed(0)}% · ${formatBytes(loaded)} of ${formatBytes(total)}`;
  }
  if (state.status === 'ready' || state.status === 'generating') return 'Loaded into memory.';
  const size = describeDownloadSize(state.modelId);
  return size ? `${size} download, depending on the device.` : '';
}

function renderState(state: SLMStateSnapshot): void {
  const { status, device, dtype } = state;
  statusText.textContent = STATUS_LABEL[status];
  statusText.dataset.status = status;
  deviceText.textContent =
    device === 'fallback' ? 'Knowledge pack' : `${device === 'webgpu' ? 'WebGPU' : 'WASM'} (${dtype})`;

  const isLoaded = status === 'ready' || status === 'generating';
  progress.value = isLoaded || status === 'loading' ? 100 : (state.progress?.percent ?? 0);
  progressText.textContent = describeProgress(state);

  loadButton.textContent =
    state.blocked
      ? 'Load anyway'
      : status === 'paused'
        ? 'Resume'
        : status === 'error'
          ? 'Retry'
          : 'Load Local SLM';
  loadButton.disabled = !['idle', 'paused', 'error'].includes(status);
  pauseButton.disabled = status !== 'downloading';

  if (status !== lastStatus) {
    lastStatus = status;
    void refreshCache();
  }
}

/** The model is fixed per client, so changing a setting mounts a new widget. */
function mountWidget(): void {
  widget?.destroy();
  lastStatus = null;
  widget = WebSLMWidget.mount({
    modelId: modelSelect.value,
    preloadOnIdle: idleToggle.checked,
  });
  widget.client.subscribe(renderState);
}

async function renderCapabilities(): Promise<void> {
  const { webgpu, softwareGpuDetected, shaderF16, wasm } = await detectCapabilities();
  byId('webgpu', HTMLElement).textContent = webgpu
    ? `Available${shaderF16 ? ', with shader-f16' : ', without shader-f16'}`
    : softwareGpuDetected
      ? 'Software renderer only, not used'
      : 'Not available';
  byId('wasm', HTMLElement).textContent = wasm ? 'Available' : 'Not available';
}

for (const model of SUPPORTED_MODELS) {
  modelSelect.add(new Option(`${model.label} (${describeDownloadSize(model.id)})`, model.id));
}
modelSelect.value = DEFAULT_MODEL_ID;

for (const question of QUESTIONS) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = question;
  button.addEventListener('click', () => void widget.ask(question));
  byId('questions', HTMLElement).append(button);
}

byId('snippet', HTMLElement).textContent = EMBED_SNIPPET;

modelSelect.addEventListener('change', mountWidget);
idleToggle.addEventListener('change', () => {
  // Unticking must not throw away a model that is loading or loaded.
  if (idleToggle.checked && widget.client.getStatus().status === 'idle') mountWidget();
});
loadButton.addEventListener('click', () => {
  const ignoreLimits = widget.client.getStatus().blocked !== null;
  widget.client.preload({ ignoreLimits }).catch(() => {}); // Failures are shown through the state.
});
pauseButton.addEventListener('click', () => widget.client.pausePreload());
clearButton.addEventListener('click', async () => {
  clearButton.disabled = true;
  try {
    await widget.client.clearCache();
    await refreshCache();
  } catch (error) {
    cacheText.textContent = `Could not clear (${error instanceof Error ? error.message : String(error)})`;
  } finally {
    clearButton.disabled = false;
  }
});
copyButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(EMBED_SNIPPET);
    copyButton.textContent = 'Copied';
  } catch {
    copyButton.textContent = 'Copy failed';
  }
  setTimeout(() => (copyButton.textContent = 'Copy'), 1600);
});

mountWidget();
void renderCapabilities();
console.info(
  `[web-slm] ${BRANDON_PORTFOLIO_KNOWLEDGE.entries.length} knowledge entries, pack ${BRANDON_PORTFOLIO_KNOWLEDGE.version}`,
);
