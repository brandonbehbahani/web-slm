/** Shared types for the SDK, worker, widget and knowledge packs. */

// ---------------------------------------------------------------------------
// Knowledge packs
// ---------------------------------------------------------------------------

export type KnowledgeCategory =
  | 'profile'
  | 'contact'
  | 'availability'
  | 'skills'
  | 'experience'
  | 'education'
  | 'project'
  | (string & {});

export interface KnowledgeLink {
  label: string;
  /** http(s), mailto or tel URL. */
  href: string;
}

export interface KnowledgeEntry {
  /** Unique, stable identifier. Used in citations. */
  id: string;
  category: KnowledgeCategory;
  title: string;
  /** One or two sentences that answer the most likely question on their own. */
  summary: string;
  /** Supporting facts, shown as bullets in instant answers. */
  details?: readonly string[];
  /** Extra facts that are searchable and given to the SLM, but not shown in instant answers. */
  context?: readonly string[];
  /** Phrases a visitor might use for this entry. An alias found in a question is a strong match. */
  aliases?: readonly string[];
  tags?: readonly string[];
  links?: readonly KnowledgeLink[];
  /**
   * Always answer word for word from the pack, even when the SLM is ready. Use it where a
   * small model's mistake would be costly (contact details) or where it drops items (lists).
   */
  exact?: boolean;
}

export interface KnowledgePack {
  id: string;
  version: string;
  /** Who or what the pack describes. `aliases` are ignored when scoring a question. */
  subject: { name: string; aliases?: readonly string[] };
  description: string;
  url?: string;
  /** Entry returned for greetings and questions with no searchable words. */
  defaultEntryId: string;
  /** Entry that unknown questions are pointed to. */
  contactEntryId?: string;
  entries: readonly KnowledgeEntry[];
  suggestedQuestions?: readonly { label: string; question: string }[];
}

export interface ScoredKnowledge {
  entry: KnowledgeEntry;
  score: number;
}

export interface Citation {
  id: string;
  title: string;
  url?: string;
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

export type SLMDevice = 'webgpu' | 'wasm' | 'fallback';

export type SLMDtype = 'q4f16' | 'q4';

export type SLMStatus =
  | 'idle'
  | 'downloading'
  | 'loading'
  | 'ready'
  | 'generating'
  | 'paused'
  | 'error'
  | 'fallback-only';

export interface SLMProgress {
  /** File that produced this update. */
  file: string;
  /** Bytes received across all model files seen so far. */
  loaded: number;
  /** Total bytes across all model files seen so far. */
  total: number;
  /** 0-100, measured on the model weights (the other files are negligible). */
  percent: number;
}

export interface SLMStateSnapshot {
  status: SLMStatus;
  /** Device answers come from right now: `fallback` until the model is ready. */
  device: SLMDevice;
  dtype: SLMDtype | null;
  modelId: string;
  progress: SLMProgress | null;
  error: string | null;
  /** Set while a device limit, and not a failure, keeps the model from loading. */
  blocked: LoadBlock | null;
}

/** Why a load was refused. `preload({ ignoreLimits: true })` loads the model anyway. */
export interface LoadBlock {
  reason: 'low-memory' | 'insufficient-storage';
  message: string;
  /** Storage only: space needed, including headroom, and space the browser reports as free. */
  requiredBytes?: number;
  availableBytes?: number;
}

export interface PreloadOptions {
  /** Skip the memory and storage checks, for example after the visitor confirmed. */
  ignoreLimits?: boolean;
}

export type SLMStateListener = (state: SLMStateSnapshot) => void;

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

export type AnswerSource = 'slm' | 'instant-knowledge';

export interface AskOptions {
  /**
   * Called per streamed chunk, after its details were checked against the facts. Chunks can
   * therefore arrive later and larger than the model wrote them. Instant answers arrive as a
   * single chunk.
   */
  onToken?: (token: string, textSoFar: string) => void;
  /**
   * Called at most once with the knowledge pack's answer, when the model has not produced any
   * checked text after about 400 ms. Show it until the promise resolves. Never called for
   * instant answers.
   */
  onPreview?: (preview: AskResponse) => void;
  /** Aborting resolves the pending answer with the checked text generated so far. */
  signal?: AbortSignal;
  maxNewTokens?: number;
  /** Skip the SLM and answer from the knowledge pack. */
  instantOnly?: boolean;
}

export interface AskResponse {
  question: string;
  /** Final text. Replaces anything streamed through `onToken`. */
  text: string;
  source: AnswerSource;
  device: SLMDevice;
  latencyMs: number;
  citations: Citation[];
  /** True when generation was stopped early. `text` is then partial, possibly empty. */
  aborted?: boolean;
  /** Set when the SLM failed, or its answer was rejected, and the knowledge pack answered instead. */
  fallbackReason?: string;
  /** Set for complete SLM answers. */
  metrics?: GenerationMetrics;
}

/** Measured in the worker, in model tokens. */
export interface GenerationMetrics {
  promptTokens: number;
  /** Includes the token that ends the answer. */
  outputTokens: number;
  /** From the start of generation to the first token. Null when there was none. */
  ttftMs: number | null;
  /** Rate after the first token. Null with fewer than two tokens. */
  tokensPerSecond: number | null;
}

// ---------------------------------------------------------------------------
// Worker protocol
// ---------------------------------------------------------------------------

export type WorkerRequest =
  | { type: 'init' | 'preload'; modelId: string; ignoreLimits?: boolean }
  | { type: 'pause' }
  | { type: 'resume' }
  | {
      type: 'generate';
      id: string;
      /** Grounded system prompt, already containing the retrieved context. */
      systemPrompt: string;
      question: string;
      maxNewTokens: number;
    }
  | { type: 'abort'; id: string }
  | { type: 'clear-cache'; id: string };

export type WorkerEvent =
  | { type: 'progress'; progress: SLMProgress }
  /** Downloads are finished and the runtime session is being created. */
  | { type: 'loading' }
  | { type: 'ready'; modelId: string; device: Exclude<SLMDevice, 'fallback'>; dtype: SLMDtype }
  | { type: 'load-error'; message: string; blocked?: LoadBlock }
  | { type: 'token'; id: string; token: string }
  | { type: 'complete'; id: string; text: string; aborted: boolean; metrics?: GenerationMetrics }
  | { type: 'generate-error'; id: string; message: string }
  | { type: 'cache-cleared'; id: string; error?: string };

/** The part of `Worker` the client relies on, so tests can inject a mock. */
export interface WorkerLike {
  postMessage(message: WorkerRequest): void;
  terminate(): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WorkerEvent>) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface WebSLMConfig {
  /** Facts that ground every answer. Defaults to Brandon's portfolio pack. */
  knowledge?: KnowledgePack;
  /** Hugging Face model id with ONNX weights. */
  modelId?: string;
  /** Start downloading the model once the page is idle. Default `false`. */
  preloadOnIdle?: boolean;
  /** Skip idle preloading for visitors with data saver on. Default `true`. */
  respectSaveData?: boolean;
  /** Most knowledge entries given to the SLM per question. Default 2. */
  topK?: number;
  /** Default 220. */
  maxNewTokens?: number;
  /** Supply your own worker, for example a mock in tests. */
  workerFactory?: () => WorkerLike;
}
