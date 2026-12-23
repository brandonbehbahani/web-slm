import { createWebSLM, type WebSLMClient } from './client';
import { limitQuestion, MAX_QUESTION_LENGTH } from './fallback';
import { BRANDON_PORTFOLIO_KNOWLEDGE } from './knowledge/portfolio';
import { createLink, renderMarkdown, type LinkFilter } from './markdown';
import { describeDownloadSize, formatBytes } from './models';
import { resolveTheme } from './theme';
import type {
  AskResponse,
  SLMDevice,
  SLMStateSnapshot,
  WebSLMConfig,
  WebSLMTheme,
  WebSLMThemeName,
} from './types';
import styles from './widget.css?inline';

export interface WebSLMWidgetOptions extends WebSLMConfig {
  /** Reuse a client. It is not destroyed with the widget. Pass the same `knowledge` to both. */
  client?: WebSLMClient;
  /** Element the widget is appended to. Default `document.body`. */
  container?: HTMLElement;
  position?: 'bottom-right' | 'bottom-left';
  title?: string;
  launcherLabel?: string;
  greeting?: string;
  /** Starter prompts. Defaults to the knowledge pack's suggested questions. */
  suggestions?: readonly { label: string; question: string }[];
  /** Open the panel immediately. Default `false`. */
  open?: boolean;
  /** A built-in theme, or your own colors on top of one. Default `dark`. */
  theme?: WebSLMThemeName | WebSLMTheme;
}

export interface WebSLMWidgetHandle {
  open(): void;
  close(): void;
  toggle(): void;
  /** Opens the panel and asks a question, as if the visitor had typed it. */
  ask(question: string): Promise<void>;
  /** Replaces the current theme, including its overrides. */
  setTheme(theme: WebSLMThemeName | WebSLMTheme): void;
  destroy(): void;
  readonly client: WebSLMClient;
}

type Tone = 'idle' | 'warming' | 'ready' | 'instant';

const DEVICE_LABEL: Record<SLMDevice, string> = {
  'browser-native': 'Chrome Built-in AI',
  webgpu: 'WebGPU',
  wasm: 'WASM',
  fallback: 'Instant Knowledge',
};

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  properties: Partial<HTMLElementTagNameMap[K]> = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return Object.assign(node, properties);
}

function describeLauncher(status: SLMStateSnapshot['status']): { tone: Tone; label: string } {
  switch (status) {
    case 'idle':
      return { tone: 'idle', label: 'Idle' };
    case 'paused':
      return { tone: 'idle', label: 'Download paused' };
    case 'downloading':
    case 'loading':
      return { tone: 'warming', label: 'Warming up' };
    case 'ready':
    case 'generating':
      return { tone: 'ready', label: 'Local SLM Ready' };
    case 'error':
    case 'fallback-only':
      return { tone: 'instant', label: 'Instant Mode' };
  }
}

function describeModel(state: SLMStateSnapshot): string {
  const { progress } = state;
  // The browser does not tell the size of its built-in model.
  const amount = progress
    ? ` ${Math.round(progress.percent)}%${progress.total ? ` of ${formatBytes(progress.total)}` : ''}`
    : '';
  switch (state.status) {
    case 'idle': {
      const size = describeDownloadSize(state.modelId);
      return `Instant answers on. Optional local AI model${size ? `: ${size} download` : ''}.`;
    }
    case 'downloading':
      return `Downloading model${amount || '…'}`;
    case 'loading':
      return 'Starting model…';
    case 'paused':
      return `Download paused${amount ? ` at${amount}` : ''}`;
    case 'ready':
    case 'generating':
      if (state.tier === 'browser-native') return "Your browser's built-in model runs on your device.";
      return state.tabRole === 'follower'
        ? 'The model runs on your device, in another tab.'
        : 'The model runs on your device.';
    case 'error':
      if (state.blocked) return `${state.blocked.message} Instant answers still work.`;
      return `Model failed to load. Instant answers still work. (${state.error ?? 'Unknown error'})`;
    case 'fallback-only':
      return 'The local model is unavailable here. Instant answers still work.';
  }
}

function describeSource({ source, device, tier }: AskResponse): string {
  if (tier === 'browser-native') return DEVICE_LABEL[device];
  return source === 'slm' ? `Local SLM · ${DEVICE_LABEL[device]}` : 'Instant Knowledge';
}

/** A stopped answer is partial or empty, so a preview that is already on screen is kept. */
function withPreview(answer: AskResponse, preview: AskResponse | null): AskResponse {
  return answer.aborted && preview ? { ...preview, aborted: true } : answer;
}

function formatLatency(ms: number): string {
  if (ms < 1) return '<1 ms';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function mount(options: WebSLMWidgetOptions = {}): WebSLMWidgetHandle {
  const knowledge = options.knowledge ?? BRANDON_PORTFOLIO_KNOWLEDGE;
  const client = options.client ?? createWebSLM(options);
  const suggestions = options.suggestions ?? knowledge.suggestedQuestions ?? [];
  const title = options.title ?? `Ask about ${knowledge.subject.aliases?.[0] ?? knowledge.subject.name}`;

  // A small model can invent URLs, so its links only work when the pack contains them.
  const knownUrls = new Set(
    knowledge.entries.flatMap((entry) => (entry.links ?? []).map((link) => link.href)),
  );
  const isKnownUrl: LinkFilter = (href) => knownUrls.has(href);

  // -- Structure ------------------------------------------------------------

  const host = document.createElement('div');
  host.dataset.webSlm = '';
  host.dataset.position = options.position ?? 'bottom-right';
  const root = host.attachShadow({ mode: 'open' });

  const deviceBadge = element('span', 'badge');
  const closeButton = element('button', 'icon-button', { type: 'button', textContent: '×' });
  closeButton.setAttribute('aria-label', 'Close chat');
  const resetButton = element('button', 'icon-button', { type: 'button', textContent: '↺' });
  resetButton.title = 'New chat';
  resetButton.setAttribute('aria-label', 'New chat');
  const titleRow = element('div', 'title-row');
  titleRow.append(
    element('h2', 'title', { textContent: title }),
    deviceBadge,
    resetButton,
    closeButton,
  );

  const modelStatus = element('span', 'model-status');
  const modelButton = element('button', 'small-button', { type: 'button' });
  const modelRow = element('div', 'model-row');
  modelRow.append(modelStatus, modelButton);

  const progressFill = element('div', 'progress-fill');
  const progressBar = element('div', 'progress');
  progressBar.setAttribute('role', 'progressbar');
  progressBar.setAttribute('aria-label', 'Model download');
  progressBar.setAttribute('aria-valuemin', '0');
  progressBar.setAttribute('aria-valuemax', '100');
  progressBar.append(progressFill);

  const header = element('header', 'header');
  header.append(titleRow, modelRow, progressBar);

  const log = element('div', 'log', { tabIndex: 0 });
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation');

  const chips = element('div', 'chips');
  for (const { label, question } of suggestions) {
    const chip = element('button', 'chip', { type: 'button', textContent: label });
    chip.addEventListener('click', () => void ask(question));
    chips.append(chip);
  }

  const input = element('textarea', 'input', {
    rows: 1,
    placeholder: 'Ask a question…',
    maxLength: MAX_QUESTION_LENGTH,
  });
  input.setAttribute('aria-label', 'Your question');
  const submitButton = element('button', 'submit', { type: 'submit' });
  const composer = element('form', 'composer');
  composer.append(input, submitButton);

  const panel = element('section', 'panel', { id: 'panel', hidden: true });
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', title);
  panel.append(header, log, chips, composer);

  const launcherDot = element('span', 'dot');
  const launcher = element('button', 'launcher', { type: 'button' });
  launcher.setAttribute('aria-controls', 'panel');
  launcher.append(
    launcherDot,
    element('span', '', { textContent: options.launcherLabel ?? 'Ask me anything' }),
  );

  const wrapper = element('div', 'root');
  wrapper.append(panel, launcher);
  root.append(element('style', '', { textContent: styles }), wrapper);

  // -- Messages -------------------------------------------------------------

  /** Answers still in progress. More than one only while a new question replaces the last. */
  let activeAnswers = 0;

  function scrollToEnd(): void {
    log.scrollTop = log.scrollHeight;
  }

  /** Runs an update and keeps following the end, unless the visitor scrolled up. */
  function updateLog(update: () => void): void {
    const wasAtEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    update();
    if (wasAtEnd) scrollToEnd();
  }

  function addAssistantMessage(text: string): { message: HTMLElement; body: HTMLElement } {
    const message = element('div', 'message assistant');
    const body = element('div', 'body');
    body.append(renderMarkdown(text));
    message.append(body);
    log.append(message);
    return { message, body };
  }

  function createMeta(response: AskResponse): HTMLElement {
    const meta = element('div', 'meta');
    const badge = element('span', 'badge', { textContent: describeSource(response) });
    badge.dataset.source = response.source;
    meta.append(badge, element('span', '', { textContent: formatLatency(response.latencyMs) }));
    if (response.aborted) meta.append(element('span', '', { textContent: 'Stopped' }));
    if (response.fallbackReason) {
      const note = element('span', '', { textContent: 'Model answer replaced' });
      note.title = response.fallbackReason;
      meta.append(note);
    }
    for (const { title: label, url } of response.citations) {
      meta.append(url ? createLink(label, url) : element('span', '', { textContent: label }));
    }
    return meta;
  }

  function renderBusy(): void {
    const busy = activeAnswers > 0;
    submitButton.textContent = busy ? 'Stop' : 'Send';
    submitButton.dataset.mode = busy ? 'stop' : 'send';
    log.setAttribute('aria-busy', String(busy));
  }

  async function ask(question: string): Promise<void> {
    const trimmed = limitQuestion(question.trim());
    if (!trimmed) return;
    open();
    chips.hidden = true;

    log.append(element('div', 'message user', { textContent: trimmed }));
    const { message, body } = addAssistantMessage('');
    body.append(element('p', 'waiting', { textContent: 'Thinking…' }));
    scrollToEnd();
    activeAnswers += 1;
    renderBusy();

    let preview: AskResponse | null = null;
    try {
      const answer = await client.ask(trimmed, {
        onPreview: (instant) => {
          preview = instant;
          const note = element('p', 'refining', { textContent: 'Refining with local model…' });
          updateLog(() => body.replaceChildren(renderMarkdown(instant.text), note));
        },
        onToken: (_token, textSoFar) => {
          // A complete preview is worth more than half a sentence, so it stays until the end.
          if (preview) return;
          updateLog(() => body.replaceChildren(renderMarkdown(textSoFar, isKnownUrl)));
        },
      });
      const response = withPreview(answer, preview);
      updateLog(() => {
        const allowLink = response.source === 'slm' ? isKnownUrl : undefined;
        body.replaceChildren(renderMarkdown(response.text, allowLink));
        message.append(createMeta(response));
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      body.replaceChildren(renderMarkdown(`Sorry, something went wrong. ${reason}`));
    } finally {
      activeAnswers -= 1;
      renderBusy();
    }
  }

  function greet(): void {
    addAssistantMessage(
      options.greeting ??
        `Hi! Ask me about ${knowledge.subject.name}. Answers come from a verified knowledge pack, and nothing you type leaves this page.`,
    );
  }

  /** An answer in progress is stopped, and its message is gone by the time it settles. */
  function startNewChat(): void {
    client.abort();
    client.clearHistory();
    log.replaceChildren();
    greet();
    chips.hidden = false;
    input.value = '';
    input.focus({ preventScroll: true });
  }

  // -- Model state ----------------------------------------------------------

  function renderState(state: SLMStateSnapshot): void {
    const { tone, label } = describeLauncher(state.status);
    launcherDot.dataset.tone = tone;
    launcher.title = label;

    deviceBadge.textContent = DEVICE_LABEL[state.device];
    deviceBadge.dataset.source = state.device === 'fallback' ? 'instant-knowledge' : 'slm';
    modelStatus.textContent = describeModel(state);

    const action = {
      idle: 'Load',
      downloading: 'Pause',
      paused: 'Resume',
      error: 'Retry',
      loading: null,
      ready: null,
      generating: null,
      'fallback-only': null,
    }[state.status];
    modelButton.hidden = action === null;
    modelButton.textContent = state.blocked ? 'Load anyway' : action;

    const percent = state.progress?.percent ?? 0;
    progressBar.hidden = state.status !== 'downloading' && state.status !== 'paused';
    progressBar.setAttribute('aria-valuenow', String(Math.round(percent)));
    progressFill.style.width = `${percent}%`;
  }

  function onModelButton(): void {
    const { status, blocked } = client.getStatus();
    if (status === 'downloading') {
      client.pausePreload();
      return;
    }
    // Pressing "Load anyway" accepts the limit. Failures are shown through the state.
    client.preload({ ignoreLimits: blocked !== null }).catch(() => {});
  }

  // -- Theme ----------------------------------------------------------------

  const prefersLight = matchMedia('(prefers-color-scheme: light)');
  let theme = options.theme;
  let themeProperties: string[] = [];

  function renderTheme(): void {
    const { scheme, properties } = resolveTheme(theme, prefersLight.matches);
    host.dataset.scheme = scheme;
    for (const name of themeProperties) host.style.removeProperty(name);
    for (const [name, value] of properties) host.style.setProperty(name, value);
    themeProperties = properties.map(([name]) => name);
  }

  function setTheme(next: WebSLMThemeName | WebSLMTheme): void {
    theme = next;
    renderTheme();
  }

  // -- Open and close -------------------------------------------------------

  function renderOpen(): void {
    launcher.setAttribute('aria-expanded', String(!panel.hidden));
  }

  function open(): void {
    if (!panel.hidden) return;
    panel.hidden = false;
    renderOpen();
    scrollToEnd();
    input.focus({ preventScroll: true });
  }

  function close(): void {
    if (panel.hidden) return;
    const hadFocus = panel.contains(root.activeElement);
    panel.hidden = true;
    renderOpen();
    if (hadFocus) launcher.focus({ preventScroll: true });
  }

  function toggle(): void {
    if (panel.hidden) open();
    else close();
  }

  // -- Events ---------------------------------------------------------------

  closeButton.addEventListener('click', close);
  resetButton.addEventListener('click', startNewChat);
  launcher.addEventListener('click', toggle);
  modelButton.addEventListener('click', onModelButton);

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (activeAnswers > 0) {
      client.abort();
      return;
    }
    const question = input.value;
    input.value = '';
    void ask(question);
  });

  input.addEventListener('keydown', (event) => {
    // While an IME is composing, Enter confirms the text instead of sending it.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (activeAnswers === 0) composer.requestSubmit();
  });

  root.addEventListener('keydown', (event) => {
    // Outside the shadow root this looks like typing on a plain element, which would
    // set off the host page's single-key shortcuts.
    event.stopPropagation();
    if ((event as KeyboardEvent).key === 'Escape') close();
  });

  // -- Start ----------------------------------------------------------------

  renderTheme();
  prefersLight.addEventListener('change', renderTheme);
  greet();
  const unsubscribe = client.subscribe(renderState);
  renderBusy();
  renderOpen();
  (options.container ?? document.body).append(host);
  if (options.open) open();

  return {
    open,
    close,
    toggle,
    ask,
    setTheme,
    client,
    destroy() {
      unsubscribe();
      prefersLight.removeEventListener('change', renderTheme);
      if (!options.client) client.destroy();
      host.remove();
    },
  };
}

export const WebSLMWidget = { mount };
