export { createWebSLM, type WebSLMClient } from './client';
export {
  WebSLMWidget,
  type WebSLMWidgetHandle,
  type WebSLMWidgetOptions,
} from './widget';
export { BRANDON_PORTFOLIO_KNOWLEDGE, buildSystemPrompt } from './knowledge/portfolio';
export { answerFromKnowledge, retrieveKnowledge } from './fallback';
export {
  checkStorage,
  clearModelCache,
  estimateFreeStorage,
  inspectModelCache,
  type ModelCacheInfo,
  type StorageBackend,
} from './cache';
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
