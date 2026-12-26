import {
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
} from '@earendil-works/pi-ai/compat';
import { registerPerplexityExtension } from './provider.js';
import { registerPerplexityCommands } from './commands.js';

export default function (pi) {
  const provider = registerPerplexityExtension(pi, {
    createAssistantMessageEventStream,
    createProvider,
    getCurrentSystemPrompt,
  });
  registerPerplexityCommands(pi);
  return provider;
}
