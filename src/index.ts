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
} from './cache';
export {
  checkMemory,
  detectBuiltInAI,
  detectCapabilities,
  getWasmThreads,
  type DeviceCapabilities,
} from './device';
export { DEFAULT_MODEL_ID, SUPPORTED_MODELS, type ModelInfo } from './models';
export type * from './types';
