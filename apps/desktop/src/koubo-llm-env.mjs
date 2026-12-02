/**
 * Resolve an OpenAI-compatible LLM route for talking-head ingest from the
 * desktop app's saved models (Settings → Agents → own models / BYOK) or
 * OpenFilm Services. Secrets stay in memory in the app process; they are
 * never logged, sent to the renderer, or written into a project.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
/** Chat Completions (`…/v1/chat/completions`) is what koubo/llm.mjs calls. */
export const KOUBO_LLM_FORMAT = 'chat';

/**
 * Pick the first OpenAI-compatible (chat) model that has a key, else OpenFilm.
 *
 * @param {{
 *   models?: { id: string, format: string, baseUrl: string, model: string }[],
 *   keyOf?: (id: string) => string | null | undefined,
 *   openfilm?: { apiKey?: string, baseUrl?: string, model?: string } | null,
 * }} [opts]
 * @returns {{ apiKey: string, baseUrl: string, model: string, source: 'byok' | 'openfilm' } | null}
 */
export function resolveStudioLlmEnv(opts = {}) {
  const keyOf = typeof opts.keyOf === 'function' ? opts.keyOf : () => null;
  const models = Array.isArray(opts.models) ? opts.models : [];
  const chat = models.filter((m) => m
    && m.format === KOUBO_LLM_FORMAT
    && String(m.baseUrl || '').trim()
    && String(m.model || '').trim()
    && String(keyOf(m.id) || '').trim());
  const first = chat[0];
  if (first) {
    return {
      apiKey: String(keyOf(first.id)),
      baseUrl: String(first.baseUrl).trim().replace(/\/+$/, ''),
      model: String(first.model).trim(),
      source: 'byok',
    };
  }
  const of = opts.openfilm;
  const ofKey = String(of?.apiKey || '').trim();
  const ofBase = String(of?.baseUrl || '').trim().replace(/\/+$/, '');
  if (ofKey && ofBase) {
    return {
      apiKey: ofKey,
      baseUrl: ofBase,
      model: String(of?.model || '').trim(),
      source: 'openfilm',
    };
  }
  return null;
}

/**
 * Fill KOUBO_LLM_* only when the process / ~/.config/koubo/llm.env did not
 * already set them. Never overwrites an explicit Koubo LLM config.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {{ apiKey?: string, baseUrl?: string, model?: string } | null} resolved
 */
export function applyStudioLlmEnv(env, resolved) {
  const next = { ...(env || {}) };
  if (!resolved) return next;
  if (!String(next.KOUBO_LLM_API_KEY || next.OPENAI_API_KEY || '').trim() && resolved.apiKey) {
    next.KOUBO_LLM_API_KEY = resolved.apiKey;
  }
  if (!String(next.KOUBO_LLM_BASE_URL || next.OPENAI_BASE_URL || '').trim() && resolved.baseUrl) {
    next.KOUBO_LLM_BASE_URL = resolved.baseUrl;
  }
  if (!String(next.KOUBO_LLM_MODEL || '').trim() && resolved.model) {
    next.KOUBO_LLM_MODEL = resolved.model;
  }
  return next;
}

/**
 * Read the sealed byok-keys map from the app data folder.
 * @param {string} dataDir
 * @param {(data: Buffer) => string} unseal
 * @returns {Record<string, string>}
 */
export function readByokKeyMap(dataDir, unseal) {
  const keysFile = join(dataDir, 'byok-keys');
  const legacy = join(dataDir, 'byok.key');
  try {
    if (existsSync(keysFile) && typeof unseal === 'function') {
      const raw = unseal(readFileSync(keysFile));
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') return obj;
    }
  } catch { /* missing or unreadable keys stay unused */ }
  try {
    if (existsSync(legacy) && typeof unseal === 'function') {
      const key = unseal(readFileSync(legacy));
      if (typeof key === 'string' && key) return { '*': key };
    }
  } catch { /* ignore */ }
  return {};
}

/**
 * Resolve from a desktop data directory (agents.json + sealed byok-keys).
 * @param {{ dataDir: string, unseal: (data: Buffer) => string, openfilm?: object | null }} opts
 */
export function resolveStudioLlmEnvFromDataDir(opts) {
  // Read agents.json directly so this module does not import agent-roster
  // (roster imports this file for resolveStudioLlmEnv).
  let models = [];
  try {
    const raw = JSON.parse(readFileSync(join(opts.dataDir, 'agents.json'), 'utf8'));
    const list = raw?.byok?.models;
    if (Array.isArray(list)) models = list;
  } catch { /* no saved models */ }
  const keys = readByokKeyMap(opts.dataDir, opts.unseal);
  const keyOf = (id) => {
    const key = keys[id];
    if (typeof key === 'string' && key) return key;
    if (typeof keys['*'] === 'string' && keys['*']) return keys['*'];
    return null;
  };
  return resolveStudioLlmEnv({ models, keyOf, openfilm: opts.openfilm || null });
}
