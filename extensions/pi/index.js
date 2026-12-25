import {
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  getDeclaredTools,
  hasNonAdditiveToolChanges,
  openAICompletionsApi,
  openAIResponsesApi,
} from '@earendil-works/pi-ai/compat';
import { registerPplxProxyExtension } from './provider.js';

export default function (pi) {
  return registerPplxProxyExtension(pi, {
    createProvider,
    getCurrentSystemPrompt,
    getCurrentTools,
    getDeclaredTools,
    hasNonAdditiveToolChanges,
    openAICompletionsApi,
    openAIResponsesApi,
  });
}
