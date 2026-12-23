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

/** `browser-native`: the browser picks the hardware for its built-in model. */
export type SLMDevice = 'browser-native' | 'webgpu' | 'wasm' | 'fallback';

/** What writes the answers: the browser's own model, the downloaded one, or the pack. */
export type SLMTier = 'browser-native' | 'local-model' | 'instant-knowledge';

/** State of Chrome's built-in model (`LanguageModel`). Only `available` needs no download. */
export type BuiltInAIStatus = 'available' | 'downloadable' | 'downloading' | 'unavailable';

/** `leader` runs the model for all tabs, `follower` uses the leader's. */
export type TabRole = 'leader' | 'follower' | 'standalone';

/**
 * Names Transformers.js gives to the weight files: `q4f16` is `model_q4f16.onnx`, `q4` is
 * `model_q4.onnx`, `int8` is `model_int8.onnx` and `q8` is `model_quantized.onnx`.
 */
export type SLMDtype = 'q4f16' | 'q4' | 'int8' | 'q8';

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
  tier: SLMTier;
  /** Null without a downloaded model. */
  dtype: SLMDtype | null;
  modelId: string;
  progress: SLMProgress | null;
  error: string | null;
  /** Set while a device limit, and not a failure, keeps the model from loading. */
  blocked: LoadBlock | null;
  /** Null until the browser has answered, which is right away where there is no such API. */
  builtInAI: BuiltInAIStatus | null;
  /** `standalone` until the model is loaded, and wherever tabs do not share it. */
  tabRole: TabRole;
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
  /**
   * Let Chrome download its built-in model if it is `downloadable`. It takes many gigabytes
   * of disk space, so only pass this after the visitor asked for it, from a click handler.
   */
  downloadBuiltInAI?: boolean;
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
  /** Set when references such as "it" or "the second one" were replaced before searching. */
  resolvedQuestion?: string;
  /** Final text. Replaces anything streamed through `onToken`. */
  text: string;
  source: AnswerSource;
  device: SLMDevice;
  tier: SLMTier;
  latencyMs: number;
  citations: Citation[];
  /** True when generation was stopped early. `text` is then partial, possibly empty. */
  aborted?: boolean;
  /** Set when the SLM failed, or its answer was rejected, and the knowledge pack answered instead. */
  fallbackReason?: string;
  /** Set for complete SLM answers. */
  metrics?: GenerationMetrics;
}

/** One question of a conversation. Kept in memory only, and never with the text of the answer. */
export interface ConversationTurn {
  question: string;
  /** With references such as "it" replaced by names. */
  resolvedQuestion: string;
  /** The entries that matched, best first. Empty when none did. */
  entryIds: readonly string[];
}

/**
 * Measured where the model runs, in model tokens. The built-in model does not always report its
 * tokens; then `promptTokens` is estimated from the length and `outputTokens` counts chunks.
 */
export interface GenerationMetrics {
  promptTokens: number;
  /** Includes the token that ends the answer. */
  outputTokens: number;
  /** From the start of generation to the first token. Null when there was none. */
  ttftMs: number | null;
  /** Rate after the first token. Null with fewer than two tokens. */
  tokensPerSecond: number | null;
  /** Prompt tokens taken from the previous prompt instead of being processed again. */
  cachedPrefixTokens?: number;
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
      /** The question that this one follows up on. */
      earlier?: string;
      maxNewTokens: number;
    }
  /** Only sent to the separate worker for embeddings, never through the tab coordinator. */
  | { type: 'embed'; id: string; modelId: string; texts: readonly string[] }
  | { type: 'abort'; id: string }
  | { type: 'clear-cache'; id: string };

export type WorkerEvent =
  | { type: 'progress'; progress: SLMProgress }
  /** Downloads are finished and the runtime session is being created. */
  | { type: 'loading' }
  | { type: 'ready'; modelId: string; device: Exclude<SLMDevice, 'fallback'>; dtype: SLMDtype | null }
  /** `unavailable`: no worker can run here, so trying again is pointless. */
  | { type: 'load-error'; message: string; blocked?: LoadBlock; unavailable?: boolean }
  /** Sent by the tab coordinator, not by the worker itself. */
  | { type: 'tab-role'; role: TabRole }
  | { type: 'token'; id: string; token: string }
  | { type: 'complete'; id: string; text: string; aborted: boolean; metrics?: GenerationMetrics }
  | { type: 'generate-error'; id: string; message: string }
  | { type: 'embeddings'; id: string; vectors: number[][] }
  | { type: 'embed-error'; id: string; message: string }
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

/** Turns texts into vectors, one per text and all of the same length. */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

export interface LocalEmbeddingsOptions {
  /** A model with mean pooling and `onnx/model_quantized.onnx`. */
  modelId?: string;
  /**
   * Cosine similarity from which an entry counts as related. Depends on the model, so set it
   * when you use one that is not in `EMBEDDING_MODELS`.
   */
  minSimilarity?: number;
}

export type EmbeddingsConfig = boolean | LocalEmbeddingsOptions | (Embedder & { minSimilarity?: number });

export interface WebSLMConfig {
  /** Facts that ground every answer. Defaults to Brandon's portfolio pack. */
  knowledge?: KnowledgePack;
  /**
   * Hugging Face model id with ONNX weights. Defaults to SmolLM2 360M, and to the smaller 135M on
   * phones, tablets and devices with little memory.
   */
  modelId?: string;
  /** Start downloading the model once the page is idle. Default `false`. */
  preloadOnIdle?: boolean;
  /** Skip idle preloading for visitors with data saver on. Default `true`. */
  respectSaveData?: boolean;
  /** Most knowledge entries given to the SLM per question. Default 2. */
  topK?: number;
  /** Default 220. */
  maxNewTokens?: number;
  /**
   * Use Chrome's built-in model when it is ready to run. It is never downloaded without
   * `preload({ downloadBuiltInAI: true })`. Default `true`.
   */
  builtInAI?: boolean;
  /**
   * Load the model in one tab and let the other tabs of this origin use it. Default `true`,
   * or `false` with a `workerFactory`, whose worker may not be meant to be shared.
   */
  shareAcrossTabs?: boolean;
  /**
   * Adds a small embedding model to the search, for questions that share no words with the pack.
   * `true` uses `TaylorAI/bge-micro-v2` (17 MB) in a worker of its own. Default `false`, which
   * downloads and runs nothing.
   */
  embeddings?: EmbeddingsConfig;
  /** Supply your own worker, for example a mock in tests. */
  workerFactory?: () => WorkerLike;
}

// ---------------------------------------------------------------------------
// Widget theme
// ---------------------------------------------------------------------------

/** `auto` follows the visitor's `prefers-color-scheme`, also when it changes. */
export type WebSLMThemeName = 'dark' | 'light' | 'auto';

/**
 * Overrides for a built-in theme. Values are CSS, and each one is set as a custom property on the
 * widget's host element: `accentText` becomes `--web-slm-accent-text`. Page styles can set the same
 * properties; the ones given here win.
 */
export interface WebSLMTheme {
  /** Where everything that is not overridden comes from. Default `dark`. */
  base?: WebSLMThemeName;
  /** Panel and launcher background. */
  bg?: string;
  /** Background of the input, buttons and starter prompts, on top of `bg`. */
  surface?: string;
  text?: string;
  /** Secondary text. */
  muted?: string;
  /** Send button, visitor messages, links and focus rings. */
  accent?: string;
  /** Text on top of `accent`. */
  accentText?: string;
  border?: string;
  /** Panel corners, as a length with a unit (`0px`, not `0`). Smaller parts scale with it. */
  radius?: string;
  fontFamily?: string;
}
