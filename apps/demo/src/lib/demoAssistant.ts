export interface OpenRouterFallbackProgress {
  attempt: number;
  maxAttempts: number;
  nextModel: string;
  failedModel: string;
  reason: string;
  waitMs: number;
}

export type OpenRouterFallbackCallback = (progress: OpenRouterFallbackProgress) => void;

export interface OpenRouterModel {
  id: string;
  name: string;
  context_length: number;
}

export interface OpenRouterFallbackSettings {
  enabled: boolean;
  maxAttempts: 2 | 3 | 5;
}

const demoModels: OpenRouterModel[] = [
  { id: 'orvexa-demo-assistant', name: 'Orvexa demo assistant (simulated)', context_length: 0 },
];

export function getSelectedOpenRouterModel() {
  return 'orvexa-demo-assistant';
}

export function setSelectedOpenRouterModel(_model: string) {}

export function getOpenRouterFallbackSettings(): OpenRouterFallbackSettings {
  return { enabled: false, maxAttempts: 2 };
}

export function setOpenRouterFallbackSettings(_settings: OpenRouterFallbackSettings) {}

export async function fetchOpenRouterModels() {
  return demoModels.map(model => ({ ...model }));
}

export async function sendOpenRouterChat() {
  return { text: 'This is a simulated response from the Orvexa demo assistant.', model: 'Orvexa demo assistant' };
}

export async function generateOpenRouterNoticeResponse() {
  return { text: 'Sample draft only — review all facts and applicable rules before use.', model: 'Orvexa demo assistant' };
}

export async function extractDocumentWithOpenRouter() {
  return { text: 'Sample extraction result. This demo does not send files to an AI provider.', model: 'Orvexa demo assistant' };
}
