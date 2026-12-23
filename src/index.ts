import type * as cache from './cache';

export { createWebSLM, type WebSLMClient } from './client';
export {
  WebSLMWidget,
  type WebSLMWidgetHandle,
  type WebSLMWidgetOptions,
} from './widget';
export { BRANDON_PORTFOLIO_KNOWLEDGE, buildSystemPrompt } from './knowledge/portfolio';
export { answerFromKnowledge, retrieveKnowledge } from './fallback';
export {
  createConversationMemory,
  type ConversationMemory,
  type ResolvedQuestion,
} from './memory';
export {
  DEFAULT_EMBEDDING_MODEL_ID,
  EMBEDDING_MODELS,
  reciprocalRankFusion,
  type EmbeddingModelInfo,
} from './embeddings';
export { buildUserPrompt, stripControlTokens } from './prompt';
export type { ModelCacheInfo, StorageBackend } from './cache';
export {
  checkMemory,
  detectBuiltInAI,
  detectCapabilities,
  getDeviceClass,
  getWasmThreads,
  type DeviceCapabilities,
} from './device';
export {
  DEFAULT_MODEL_ID,
  getDefaultModelId,
  recommendModel,
  SUPPORTED_MODELS,
  type ModelInfo,
  type ModelRecommendation,
  type ModelTier,
} from './models';
export { registerOffline, type OfflineStatus } from './offline';
export type * from './types';

// The code for stored files is only needed with a model, so it is loaded on the first call.
export const checkStorage: typeof cache.checkStorage = async (...args) =>
  (await import('./cache')).checkStorage(...args);
export const clearModelCache: typeof cache.clearModelCache = async () =>
  (await import('./cache')).clearModelCache();
export const estimateFreeStorage: typeof cache.estimateFreeStorage = async () =>
  (await import('./cache')).estimateFreeStorage();
export const inspectModelCache: typeof cache.inspectModelCache = async (...args) =>
  (await import('./cache')).inspectModelCache(...args);
