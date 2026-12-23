export { createWebSLM, type WebSLMClient } from './client';
export {
  WebSLMWidget,
  type WebSLMWidgetHandle,
  type WebSLMWidgetOptions,
} from './widget';
export { BRANDON_PORTFOLIO_KNOWLEDGE, buildSystemPrompt } from './knowledge/portfolio';
export { answerFromKnowledge, retrieveKnowledge } from './fallback';
export { clearModelCache, inspectModelCache, type ModelCacheInfo } from './cache';
export { detectCapabilities, type DeviceCapabilities } from './device';
export { DEFAULT_MODEL_ID, SUPPORTED_MODELS, type ModelInfo } from './models';
export type * from './types';
