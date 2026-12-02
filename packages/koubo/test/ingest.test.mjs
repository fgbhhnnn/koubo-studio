import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestTalkingHead } from '../src/ingest.mjs';
import { reapplyTemplate } from '../src/project.mjs';

const fixture = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transcript.json'), 'utf8'));

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'koubo-ingest-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('ingest auto-assigns classic-performance when no template is chosen', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    const progress = [];
    const result = await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      title: '测试口播',
      transcript: fixture,
      env: {},
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      refine: async (plan) => plan,
      onProgress: (e) => progress.push(e),
    });
    assert.equal(result.templateId, 'classic-performance');
    assert.equal(result.templateSource, 'auto');
    const workflow = JSON.parse(await readFile(join(outDir, 'koubo', 'workflow.json'), 'utf8'));
    assert.equal(workflow.mode, 'talking-head');
    assert.equal(workflow.templateId, 'classic-performance');
    assert.equal(workflow.templateSource, 'auto');
    assert.equal(workflow.sourceVideoName, 'talk.mp4');
    const dumped = JSON.stringify(workflow) + progress.map((p) => p.message).join('\n');
    assert.doesNotMatch(dumped, /sk_|api[_-]?key/i);
    assert.ok(existsSync(join(outDir, 'film.html')));
    assert.ok(existsSync(join(outDir, 'assets', 'talking-clean.mp4')));
  });
});

test('a user-picked template is stored as a user choice', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    const result = await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      transcript: fixture,
      templateId: 'classic-performance',
      env: {},
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      refine: async (plan) => plan,
    });
    assert.equal(result.templateSource, 'user');
    const plan = JSON.parse(await readFile(join(outDir, 'koubo', 'plan.json'), 'utf8'));
    assert.equal(plan.template.id, 'classic-performance');
    assert.equal(plan.template.source, 'user');
  });
});

test('unknown template id fails before cutting', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    let cutCalled = false;
    await assert.rejects(() => ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir: join(dir, 'project'),
      transcript: fixture,
      templateId: 'does-not-exist',
      env: {},
      cut: async () => { cutCalled = true; },
    }), /未知模板/);
    assert.equal(cutCalled, false);
  });
});

test('reapplyTemplate records a new user-chosen pack without requiring a key', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      title: '换模板',
      transcript: fixture,
      env: {},
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      refine: async (plan) => plan,
    });
    const again = await reapplyTemplate({ outDir, templateId: 'classic-performance', env: {} });
    assert.equal(again.templateId, 'classic-performance');
    assert.equal(again.templateSource, 'user');
    const workflow = JSON.parse(await readFile(join(outDir, 'koubo', 'workflow.json'), 'utf8'));
    assert.equal(workflow.templateSource, 'user');
    assert.equal(workflow.title, '换模板');
  });
});

test('ingest without a transcript or key fails with NO_API_KEY', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    await assert.rejects(() => ingestTalkingHead({
      video,
      outDir: join(dir, 'project'),
      env: {},
      home: dir,
    }), (err) => err.code === 'NO_API_KEY');
  });
});


test('ingest reports a no-key LLM notice and records llm status in plan and workflow', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    const progress = [];
    await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      title: '测试口播',
      transcript: fixture,
      env: {},
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      detectSilencesFn: async () => [],
      refine: async (plan) => ({ ...plan, llm: { used: false, reason: 'no-key' } }),
      onProgress: (e) => progress.push(e),
    });
    const messages = progress.map((p) => p.message).join('\n');
    assert.match(messages, /未检测到可用的大模型配置/);
    const plan = JSON.parse(await readFile(join(outDir, 'koubo', 'plan.json'), 'utf8'));
    assert.equal(plan.llm.used, false);
    assert.equal(plan.llm.reason, 'no-key');
    const workflow = JSON.parse(await readFile(join(outDir, 'koubo', 'workflow.json'), 'utf8'));
    assert.equal(workflow.llm.used, false);
    assert.equal(workflow.llm.reason, 'no-key');
    assert.doesNotMatch(JSON.stringify({ plan: plan.llm, workflow: workflow.llm, messages }), /sk_|api[_-]?key/i);
  });
});

test('ingest reports LLM extra cuts and a sanitized error fallback', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    const progress = [];
    await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      transcript: fixture,
      env: { KOUBO_LLM_API_KEY: 'sk_test_not_leaked', KOUBO_LLM_BASE_URL: 'https://example.test/v1' },
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      detectSilencesFn: async () => [],
      refine: async (plan) => ({
        ...plan,
        cleanDuration: Math.max(0, (plan.cleanDuration || 4) - 1.5),
        deleteEvents: [...(plan.deleteEvents || []), { start: 1, end: 1.5, reason: 'retake', text: '不对' }],
        llm: { used: true, reason: 'ok', extraCount: 1, extraSeconds: 1.5, model: 'gpt-4.1' },
      }),
      onProgress: (e) => progress.push(e),
    });
    const messages = progress.map((p) => p.message).join('\n');
    assert.match(messages, /大模型逐词复核完成/);
    assert.match(messages, /新增裁掉/);
    assert.doesNotMatch(messages, /sk_test_not_leaked/);
    const plan = JSON.parse(await readFile(join(outDir, 'koubo', 'plan.json'), 'utf8'));
    assert.equal(plan.llm.used, true);
    const workflow = JSON.parse(await readFile(join(outDir, 'koubo', 'workflow.json'), 'utf8'));
    assert.equal(workflow.llm.used, true);
  });
});

test('ingest reports a sanitized LLM error and falls back to the rule plan', async () => {
  await withTemp(async (dir) => {
    const video = join(dir, 'talk.mp4');
    await writeFile(video, 'fake-video');
    const outDir = join(dir, 'project');
    const progress = [];
    await ingestTalkingHead({
      home: join(dir, 'home'),
      video,
      outDir,
      transcript: fixture,
      env: {},
      cut: async ({ output }) => { await mkdir(dirname(output), { recursive: true }); await writeFile(output, 'clean'); },
      probe: async () => 12,
      detectSilencesFn: async () => [],
      refine: async (plan) => ({
        ...plan,
        engine: 'rules',
        llm: { used: false, reason: 'error', status: 'HTTP 401', message: 'unauthorized api_key=sk_live_SECRET' },
      }),
      onProgress: (e) => progress.push(e),
    });
    const messages = progress.map((p) => p.message).join('\n');
    assert.match(messages, /大模型逐词复核失败/);
    assert.doesNotMatch(messages, /sk_live_SECRET/);
  });
});
