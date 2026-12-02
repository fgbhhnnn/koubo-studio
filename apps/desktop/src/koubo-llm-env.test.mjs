import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveStudioLlmEnv, applyStudioLlmEnv, resolveStudioLlmEnvFromDataDir } from './koubo-llm-env.mjs';

const keys = {
  m1: 'sk-byok-chat-secret-aaaa',
  m2: 'sk-byok-anthropic-secret',
};

test('resolveStudioLlmEnv prefers the first chat-format BYOK model that has a key', () => {
  const models = [
    { id: 'm2', format: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-3' },
    { id: 'm1', format: 'chat', baseUrl: 'https://sub.lllltt.com/v1/', model: 'gpt-4.1' },
    { id: 'm3', format: 'responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  ];
  const resolved = resolveStudioLlmEnv({ models, keyOf: (id) => keys[id] || null });
  assert.equal(resolved.source, 'byok');
  assert.equal(resolved.baseUrl, 'https://sub.lllltt.com/v1');
  assert.equal(resolved.model, 'gpt-4.1');
  assert.equal(resolved.apiKey, 'sk-byok-chat-secret-aaaa');
});

test('resolveStudioLlmEnv falls back to OpenFilm Services when no chat BYOK key exists', () => {
  const models = [
    { id: 'm2', format: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-3' },
  ];
  const resolved = resolveStudioLlmEnv({
    models,
    keyOf: (id) => keys[id] || null,
    openfilm: { apiKey: 'of-account-key', baseUrl: 'https://api.openfilm.example/v1', model: 'gpt-6.2-sol' },
  });
  assert.equal(resolved.source, 'openfilm');
  assert.equal(resolved.baseUrl, 'https://api.openfilm.example/v1');
  assert.equal(resolved.model, 'gpt-6.2-sol');
  assert.equal(resolved.apiKey, 'of-account-key');
});

test('applyStudioLlmEnv fills missing Koubo vars and never overwrites llm.env', () => {
  const resolved = { apiKey: 'sk-studio', baseUrl: 'https://sub.lllltt.com/v1', model: 'gpt-4.1', source: 'byok' };
  const filled = applyStudioLlmEnv({ PATH: '/bin' }, resolved);
  assert.equal(filled.KOUBO_LLM_API_KEY, 'sk-studio');
  assert.equal(filled.KOUBO_LLM_BASE_URL, 'https://sub.lllltt.com/v1');
  assert.equal(filled.KOUBO_LLM_MODEL, 'gpt-4.1');

  const kept = applyStudioLlmEnv({
    KOUBO_LLM_API_KEY: 'sk-from-file',
    KOUBO_LLM_BASE_URL: 'https://already.example/v1',
    KOUBO_LLM_MODEL: 'file-model',
  }, resolved);
  assert.equal(kept.KOUBO_LLM_API_KEY, 'sk-from-file');
  assert.equal(kept.KOUBO_LLM_BASE_URL, 'https://already.example/v1');
  assert.equal(kept.KOUBO_LLM_MODEL, 'file-model');
});

test('resolveStudioLlmEnvFromDataDir reads agents.json and sealed byok-keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'koubo-byok-'));
  try {
    const agents = {
      shown: { byok: true },
      byok: {
        models: [
          { id: 'm1', name: 'gateway', format: 'chat', baseUrl: 'https://sub.lllltt.com/v1', model: 'gpt6.2sol', last4: 'aaaa' },
        ],
      },
    };
    await writeFile(join(dir, 'agents.json'), JSON.stringify(agents));
    const keyMap = { m1: 'sk-byok-chat-secret-aaaa' };
    const seal = (text) => Buffer.from(`sealed:${text}`);
    const unseal = (data) => data.toString().replace(/^sealed:/, '');
    await writeFile(join(dir, 'byok-keys'), seal(JSON.stringify(keyMap)));
    const resolved = resolveStudioLlmEnvFromDataDir({ dataDir: dir, unseal });
    assert.equal(resolved.source, 'byok');
    assert.equal(resolved.apiKey, 'sk-byok-chat-secret-aaaa');
    assert.equal(resolved.baseUrl, 'https://sub.lllltt.com/v1');
    assert.doesNotMatch(JSON.stringify({ source: resolved.source, baseUrl: resolved.baseUrl, model: resolved.model }), /sk-byok/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
