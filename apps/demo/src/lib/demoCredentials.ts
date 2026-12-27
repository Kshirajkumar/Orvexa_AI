export function isDesktopApp() {
  return false;
}

export async function hasOpenRouterApiKey() {
  return false;
}

export async function getOpenRouterApiKey() {
  return null;
}

export async function saveOpenRouterApiKey(_key: string) {
  throw new Error('API keys are not accepted in the Orvexa demo.');
}

export async function deleteOpenRouterApiKey() {
  return;
}
