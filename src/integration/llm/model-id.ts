/**
 * Policy for a model id that comes from outside the process (dispatch
 * payload, routing configuration): allowed characters, length, and a known
 * provider prefix when the id has one.
 */
const MODEL_REGEX = /^[a-z0-9.\-_/]+$/i;
const MODEL_PROVIDER_ALLOWLIST = new Set(["openai", "gemini", "anthropic"]);

export function isValidModelString(model: string): boolean {
  if (model.length === 0 || model.length > 64) return false;
  if (!MODEL_REGEX.test(model)) return false;
  const slash = model.indexOf("/");
  if (slash === -1) return true; // bare model name (e.g. "gpt-4o-mini")
  const provider = model.slice(0, slash).toLowerCase();
  return MODEL_PROVIDER_ALLOWLIST.has(provider);
}
