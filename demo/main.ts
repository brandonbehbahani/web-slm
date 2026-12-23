import {
  BRANDON_PORTFOLIO_KNOWLEDGE,
  createWebSLM,
  detectCapabilities,
  getDefaultModelId,
  getDeviceClass,
  inspectModelCache,
  recommendModel,
  registerOffline,
  SUPPORTED_MODELS,
  WebSLMWidget,
  type AskResponse,
  type BuiltInAIStatus,
  type OfflineStatus,
  type SLMDevice,
  type SLMStateSnapshot,
  type SLMStatus,
  type StorageBackend,
  type TabRole,
  type WebSLMClient,
  type WebSLMTheme,
  type WebSLMThemeName,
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
  'Tell me more about the second one',
  'Is Brandon available for hire?',
  'How can I contact Brandon?',
];

const CUSTOM_THEME: WebSLMTheme = {
  base: 'light',
  bg: '#fff7ed',
  surface: '#ffedd5',
  text: '#431407',
  muted: '#7c4a2d',
  accent: '#be123c',
  accentText: '#ffffff',
  border: '#fdba74',
  radius: '4px',
  fontFamily: "Georgia, 'Times New Roman', serif",
};

const THEMES: { label: string; theme: WebSLMThemeName | WebSLMTheme }[] = [
  { label: 'Dark', theme: 'dark' },
  { label: 'Light', theme: 'light' },
  { label: 'Auto', theme: 'auto' },
  { label: 'Custom', theme: CUSTOM_THEME },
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

const DEVICE_LABEL: Record<SLMDevice, string> = {
  'browser-native': 'Chrome Built-in AI',
  webgpu: 'WebGPU',
  wasm: 'WASM',
  fallback: 'Knowledge pack',
};

const BUILT_IN_LABEL: Record<BuiltInAIStatus, string> = {
  available: 'Available, no download needed',
  downloadable: 'Supported, but not downloaded',
  downloading: 'Being downloaded by Chrome',
  unavailable: 'Not available',
};

const TAB_ROLE_LABEL: Record<TabRole, string> = {
  leader: 'Leader, runs the model for all tabs',
  follower: 'Follower, uses the model of another tab',
  standalone: 'Standalone',
};

const BACKEND_LABEL: Record<StorageBackend, string> = {
  opfs: 'OPFS',
  'cache-api': 'Cache API',
  none: 'Not available',
};

const OFFLINE_LABEL: Record<OfflineStatus, string> = {
  unsupported: 'Service Worker not available',
  installing: 'Storing the page and the runtime…',
  ready: 'Ready, Service Worker active',
  failed: 'Not ready, the Service Worker could not be installed',
};

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const node = document.getElementById(id);
  if (!(node instanceof type)) throw new Error(`Missing #${id}`);
  return node;
}

const statusText = byId('status', HTMLElement);
const deviceText = byId('device', HTMLElement);
const cacheText = byId('cache', HTMLElement);
const partialText = byId('partial', HTMLElement);
const offlineText = byId('offline', HTMLElement);
const progress = byId('progress', HTMLProgressElement);
const progressText = byId('progress-text', HTMLElement);
const modelSelect = byId('model', HTMLSelectElement);
const loadButton = byId('load', HTMLButtonElement);
const pauseButton = byId('pause', HTMLButtonElement);
const clearButton = byId('clear', HTMLButtonElement);
const idleToggle = byId('idle', HTMLInputElement);
const builtInDownloadButton = byId('built-in-download', HTMLButtonElement);
const builtInToggle = byId('use-built-in', HTMLInputElement);
const shareToggle = byId('share', HTMLInputElement);
const copyButton = byId('copy', HTMLButtonElement);

let widget: WebSLMWidgetHandle;
let client: WebSLMClient | undefined;
let theme: WebSLMThemeName | WebSLMTheme = 'dark';
let lastStatus: SLMStatus | null = null;

async function refreshCache(): Promise<void> {
  const modelId = modelSelect.value;
  try {
    const cache = await inspectModelCache(modelId);
    if (modelId !== modelSelect.value) return;
    const { files, bytes, partialBytes, persisted, backend } = cache;
    cacheText.textContent = files ? `${files} files, ${formatBytes(bytes)}` : 'None';
    partialText.textContent = partialBytes ? `${formatBytes(partialBytes)}, can be resumed` : 'None';
    const kept = persisted === null ? '' : persisted ? ', persisted' : ', best-effort';
    byId('storage', HTMLElement).textContent = `${BACKEND_LABEL[backend]}${cache.available ? kept : ''}`;
  } catch (error) {
    cacheText.textContent = `Unreadable (${error instanceof Error ? error.message : String(error)})`;
  }
}

function describeProgress(state: SLMStateSnapshot): string {
  if (state.error) return state.error;
  if (state.progress) {
    const { loaded, total, percent } = state.progress;
    // The browser does not tell the size of its built-in model.
    if (!total) return `${percent.toFixed(0)}%`;
    return `${percent.toFixed(0)}% · ${formatBytes(loaded)} of ${formatBytes(total)}`;
  }
  if (state.status === 'ready' || state.status === 'generating') return 'Loaded into memory.';
  const size = describeDownloadSize(state.modelId);
  return size ? `${size} download, depending on the device.` : '';
}

function renderConversation(resolvedQuestion?: string): void {
  const turns = client?.getHistory().length ?? 0;
  byId('turns', HTMLElement).textContent = turns
    ? `${turns} ${turns === 1 ? 'question' : 'questions'} remembered`
    : 'Nothing remembered';
  byId('resolved', HTMLElement).textContent = resolvedQuestion ?? 'As it was asked';
}

function renderAnswer({ tier, device, latencyMs, metrics, resolvedQuestion }: AskResponse): void {
  renderConversation(resolvedQuestion);
  const parts = [DEVICE_LABEL[device], `${(latencyMs / 1000).toFixed(2)} s`];
  if (metrics) {
    const { ttftMs, tokensPerSecond, outputTokens } = metrics;
    if (ttftMs !== null) parts.push(`first token ${(ttftMs / 1000).toFixed(2)} s`);
    if (tokensPerSecond !== null) parts.push(`${tokensPerSecond.toFixed(2)} tok/s`);
    parts.push(`${outputTokens} tokens`);
  }
  byId('last-answer', HTMLElement).textContent = parts.join(' · ');

  if (!metrics) return;
  const { cachedPrefixTokens, promptTokens } = metrics;
  byId('kv-cache', HTMLElement).textContent =
    cachedPrefixTokens === undefined
      ? tier === 'browser-native'
        ? 'Managed by the browser'
        : 'Not reported'
      : `Reused ${cachedPrefixTokens} of ${promptTokens} prompt tokens`;
}

function renderState(state: SLMStateSnapshot): void {
  const { status, device, dtype, builtInAI, tabRole } = state;
  statusText.textContent = STATUS_LABEL[status];
  statusText.dataset.status = status;
  deviceText.textContent = `${DEVICE_LABEL[device]}${dtype ? ` (${dtype})` : ''}`;
  // The status of the browser itself comes from `renderCapabilities`, also when it is not used.
  if (builtInAI && builtInToggle.checked) renderBuiltInAI(builtInAI);
  byId('tab-role', HTMLElement).textContent = TAB_ROLE_LABEL[tabRole];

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

function renderBuiltInAI(status: BuiltInAIStatus): void {
  byId('built-in', HTMLElement).textContent = BUILT_IN_LABEL[status];
  builtInDownloadButton.hidden = status !== 'downloadable' || !builtInToggle.checked;
}

/** The settings are fixed per client, so changing one mounts a new widget. */
function mountWidget(): void {
  widget?.destroy();
  client?.destroy();
  lastStatus = null;
  const created = createWebSLM({
    modelId: modelSelect.value,
    preloadOnIdle: idleToggle.checked,
    builtInAI: builtInToggle.checked,
    shareAcrossTabs: shareToggle.checked,
  });
  client = created;
  widget = WebSLMWidget.mount({
    theme,
    client: {
      ...created,
      async ask(question, options) {
        const answer = await created.ask(question, options);
        renderAnswer(answer);
        return answer;
      },
      clearHistory() {
        created.clearHistory();
        renderConversation();
      },
    },
  });
  created.subscribe(renderState);
  renderConversation();
}

async function renderCapabilities(): Promise<void> {
  const capabilities = await detectCapabilities();
  const { webgpu, softwareGpuDetected, shaderF16, wasm, wasmThreads, crossOriginIsolated, builtInAI } =
    capabilities;
  const { model, target, instantOnly } = recommendModel(capabilities);
  byId('recommended', HTMLElement).textContent = instantOnly
    ? `Instant answers, or ${model.label} (${model.tier})`
    : `${model.label} (${model.tier}${target ? `, ${target.dtype} on ${DEVICE_LABEL[target.device]}` : ''})`;
  byId('webgpu', HTMLElement).textContent = webgpu
    ? `Available${shaderF16 ? ', with shader-f16' : ', without shader-f16'}`
    : softwareGpuDetected
      ? 'Software renderer only, not used'
      : 'Not available';
  byId('wasm', HTMLElement).textContent = wasm
    ? `Available, ${wasmThreads} ${wasmThreads === 1 ? 'thread' : 'threads'}`
    : 'Not available';
  byId('isolated', HTMLElement).textContent = crossOriginIsolated
    ? 'Yes'
    : 'No, so WASM cannot use more threads';
  renderBuiltInAI(builtInAI);
}

for (const model of SUPPORTED_MODELS) {
  modelSelect.add(
    new Option(`${model.label}, ${model.tier} (${describeDownloadSize(model.id)})`, model.id),
  );
}
modelSelect.value = getDefaultModelId(getDeviceClass());

for (const question of QUESTIONS) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = question;
  button.addEventListener('click', () => void widget.ask(question));
  byId('questions', HTMLElement).append(button);
}

function renderTheme(): void {
  for (const button of byId('themes', HTMLElement).children) {
    button.setAttribute('aria-pressed', String(THEMES.find(({ label }) => label === button.textContent)?.theme === theme));
  }
  const value =
    typeof theme === 'string'
      ? `'${theme}'`
      : JSON.stringify(theme, null, 2).replace(/^(\s+)"(\w+)":/gm, '$1$2:');
  byId('theme-code', HTMLElement).textContent = `widget.setTheme(${value});`;
}

for (const choice of THEMES) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = choice.label;
  button.addEventListener('click', () => {
    theme = choice.theme;
    widget.setTheme(theme);
    widget.open();
    renderTheme();
  });
  byId('themes', HTMLElement).append(button);
}
renderTheme();

byId('snippet', HTMLElement).textContent = EMBED_SNIPPET;

modelSelect.addEventListener('change', mountWidget);
builtInToggle.addEventListener('change', () => {
  mountWidget();
  void renderCapabilities();
});
shareToggle.addEventListener('change', mountWidget);
builtInDownloadButton.addEventListener('click', () => {
  // Failures are shown through the state.
  client?.preload({ downloadBuiltInAI: true }).catch(() => {});
});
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
if (import.meta.env.PROD) {
  void registerOffline((status) => (offlineText.textContent = OFFLINE_LABEL[status]));
} else {
  offlineText.textContent = 'Only in the built demo';
}
console.info(
  `[web-slm] ${BRANDON_PORTFOLIO_KNOWLEDGE.entries.length} knowledge entries, pack ${BRANDON_PORTFOLIO_KNOWLEDGE.version}`,
);
