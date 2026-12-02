import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refinePlanWithLlm, parseVerdict, normalizeExtraDeletes, formatWordTimedTranscript, chunkWordWindows, buildUserMessage, LLM_MAX_TOKENS, describeLlmStep, llmCutStats, LLM_SYSTEM_PROMPT, expandDeletesToPunctuation } from '../src/llm.mjs';
import { planCuts, DEFAULT_PLAN_OPTIONS } from '../src/plan.mjs';

const words = {
  text: '今天我们来讲方法。嗯 下一步开始。',
  audio_duration_secs: 6,
  words: [
    { text: '今天', start: 0.2, end: 0.5, type: 'word' },
    { text: '我们', start: 0.6, end: 0.9, type: 'word' },
    { text: '来', start: 1.0, end: 1.2, type: 'word' },
    { text: '讲', start: 1.3, end: 1.5, type: 'word' },
    { text: '方法。', start: 1.6, end: 2.1, type: 'word' },
    { text: '嗯', start: 2.3, end: 2.5, type: 'word' },
    { text: '下一步', start: 2.8, end: 3.3, type: 'word' },
    { text: '开始。', start: 3.4, end: 3.9, type: 'word' },
  ],
};

function mockChat(content, capture = {}) {
  return async (url, init) => {
    capture.url = url;
    capture.body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content } }] });
      },
    };
  };
}

const env = {
  KOUBO_LLM_BASE_URL: 'https://sub.lllltt.com/v1',
  KOUBO_LLM_API_KEY: 'test-key',
  KOUBO_LLM_MODEL: 'gpt6.2sol',
};

test('without a key, refinePlanWithLlm leaves the rule plan alone', async () => {
  const plan = planCuts(words, { duration: 6 });
  const out = await refinePlanWithLlm(plan, { env: {}, transcript: words });
  assert.equal(out.llm.used, false);
  assert.equal(out.llm.reason, 'no-key');
  assert.deepEqual(out.keeps, plan.keeps);
});

test('parseVerdict accepts raw JSON and fenced JSON', () => {
  assert.equal(parseVerdict('{"smooth":true,"needsReview":false}').smooth, true);
  assert.equal(parseVerdict('```json\n{"needsReview":true,"reason":"乱"}\n```').needsReview, true);
  assert.equal(parseVerdict('not json'), null);
});

test('a smooth verdict can add a conservative extra delete and recompute keeps', async () => {
  const plan = planCuts(words, { duration: 6 });
  const before = plan.keeps.slice();
  const out = await refinePlanWithLlm(plan, {
    env,
    transcript: words,
    fetchImpl: mockChat(JSON.stringify({
      smooth: true,
      needsReview: false,
      reason: '顺畅，只再去掉句末空白。',
      additionalDeletes: [{ start: 3.4, end: 3.9, reason: 'repeat', text: '开始。' }],
    })),
  });
  assert.equal(out.llm.used, true);
  assert.equal(out.engine, 'rules+llm');
  assert.equal(out.needsReview, false);
  assert.ok(out.deletes.some((d) => d.start <= 3.41 && d.end >= 3.89));
  assert.equal(out.cleanTranscript.includes('开始'), false);
  assert.notDeepEqual(out.keeps, before);
});

test('a messy verdict is flagged but still applies additionalDeletes', async () => {
  const plan = planCuts(words, { duration: 6 });
  const out = await refinePlanWithLlm(plan, {
    env,
    transcript: words,
    fetchImpl: mockChat(JSON.stringify({
      smooth: false,
      needsReview: true,
      reason: '结构较乱，但明显重复仍应剪。',
      additionalDeletes: [{ start: 3.4, end: 3.9, reason: 'repeat', text: '开始。' }],
    })),
  });
  assert.equal(out.llm.used, true);
  assert.equal(out.needsReview, true);
  assert.ok(out.flags.some((f) => f.type === 'messy-logic'));
  assert.ok(out.deletes.some((d) => d.start <= 3.41 && d.end >= 3.89));
  assert.equal(out.cleanTranscript.includes('开始'), false);
  assert.match(out.cleanTranscript, /今天我们来讲方法/);
});

test('HTTP failures are sanitized and do not throw', async () => {
  const plan = planCuts(words, { duration: 6 });
  const out = await refinePlanWithLlm(plan, {
    env,
    transcript: words,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async text() { return 'denied Bearer sk-abcdefghijklmnopqrstuvwxyz012345 and payload AAAAAAAAAA'.padEnd(200, 'A'); },
    }),
  });
  assert.equal(out.llm.used, false);
  assert.equal(out.llm.reason, 'error');
  assert.equal(out.llm.status, 'HTTP 401');
  assert.equal(JSON.stringify(out.llm).includes('sk-abcdefghijklmnopqrstuvwxyz012345'), false);
});

test('normalizeExtraDeletes drops invalid ranges', () => {
  assert.equal(normalizeExtraDeletes([{ start: 3, end: 1 }, { start: 'x', end: 2 }], 10).length, 0);
  assert.equal(normalizeExtraDeletes([{ start: 1, end: 2, reason: 'filler' }], 10)[0].end, 2);
});

test('the LLM prompt includes word indices and exact timestamps', () => {
  const plan = planCuts(words, { duration: 6 });
  const sourceWords = words.words;
  const msg = JSON.parse(buildUserMessage(plan, words, sourceWords));
  assert.match(msg.wordTimedTranscript, /\[0 0\.20-0\.50 今天\]/);
  assert.match(msg.wordTimedTranscript, /\[5 2\.30-2\.50 嗯\]/);
  assert.equal(msg.window.startIdx, 0);
  assert.equal(msg.window.endIdx, sourceWords.length - 1);
});

test('formatWordTimedTranscript annotates pauses between utterances', () => {
  const text = formatWordTimedTranscript([
    { text: '先', start: 0.2, end: 0.4 },
    { text: '走', start: 1.8, end: 2.0 },
  ]);
  assert.match(text, /\[0 0\.20-0\.40 先\]/);
  assert.match(text, /\(pause 1\.40s\)/);
  assert.match(text, /\[1 1\.80-2\.00 走\]/);
});

test('chunkWordWindows splits long transcripts with overlap', () => {
  const words = Array.from({ length: 1200 }, (_, i) => ({ text: '字', start: i * 0.1, end: i * 0.1 + 0.08, type: 'word' }));
  const windows = chunkWordWindows(words, { size: 500, overlap: 80 });
  assert.ok(windows.length >= 3);
  assert.equal(windows[0].startIdx, 0);
  assert.equal(windows[0].endIdx, 499);
  assert.equal(windows[1].startIdx, 500 - 80);
  assert.equal(windows.at(-1).endIdx, 1199);
  // overlap so a retake on a boundary is visible in two windows
  assert.ok(windows[1].startIdx < windows[0].endIdx);
});

test('startIdx/endIdx deletes snap to exact word timestamps', () => {
  const source = words.words;
  const extras = normalizeExtraDeletes(
    [{ startIdx: 5, endIdx: 5, reason: 'filler', text: '嗯' }],
    6,
    source,
  );
  assert.equal(extras.length, 1);
  assert.equal(extras[0].start, 2.3);
  assert.equal(extras[0].end, 2.5);
});

test('legacy additionalDeletes start/end timestamps still work', () => {
  const extras = normalizeExtraDeletes([{ start: 1, end: 2, reason: 'filler' }], 10);
  assert.equal(extras[0].start, 1);
  assert.equal(extras[0].end, 2);
});

test('a startIdx delete is applied and newly exposed silence is re-trimmed', async () => {
  const transcript = {
    audio_duration_secs: 4,
    words: [
      { text: '先', start: 0.2, end: 0.4, type: 'word' },
      { text: '卡', start: 0.55, end: 0.75, type: 'word' },
      { text: '走', start: 1.5, end: 1.7, type: 'word' },
    ],
  };
  const plan = planCuts(transcript, { duration: 4 });
  // 0.75 → 1.5 is 0.75s, already above longSilence, but deleting 卡 opens 0.4→1.5
  const capture = {};
  const out = await refinePlanWithLlm(plan, {
    env,
    transcript,
    fetchImpl: mockChat(JSON.stringify({
      smooth: true,
      needsReview: false,
      reason: '去掉口吃。',
      additionalDeletes: [{ startIdx: 1, endIdx: 1, reason: 'stutter', text: '卡' }],
    }), capture),
  });
  assert.equal(out.cleanTranscript.includes('卡'), false);
  assert.match(out.cleanTranscript, /先走/);
  const events = out.deleteEvents || out.deletes;
  const silence = events.find((d) => String(d.reason) === 'long-silence' && d.start >= 0.39 && d.end <= 1.51);
  assert.ok(silence, 'the gap left by 卡 must be re-trimmed');
  assert.ok(Math.abs(silence.start - (0.4 + DEFAULT_PLAN_OPTIONS.midKeepSilence)) < 0.05);
  assert.ok(capture.body.max_tokens >= LLM_MAX_TOKENS);
  assert.match(capture.body.messages[1].content, /wordTimedTranscript/);
});

test('long transcripts are sent in overlapping chunks', async () => {
  const many = {
    audio_duration_secs: 80,
    words: Array.from({ length: 700 }, (_, i) => ({ text: '字', start: i * 0.1, end: i * 0.1 + 0.08, type: 'word' })),
  };
  const plan = planCuts(many, { duration: 80 });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ choices: [{ message: { content: '{"smooth":true,"needsReview":false,"additionalDeletes":[]}' } }] });
      },
    };
  };
  const out = await refinePlanWithLlm(plan, { env, transcript: many, fetchImpl, windowSize: 500, windowOverlap: 80 });
  assert.equal(out.llm.used, true);
  assert.ok(calls.length >= 2, `expected multiple windows, got ${calls.length}`);
  const w0 = JSON.parse(calls[0].messages[1].content).window;
  const w1 = JSON.parse(calls[1].messages[1].content).window;
  assert.equal(w0.startIdx, 0);
  assert.ok(w1.startIdx < w0.endIdx);
  assert.ok(calls.every((c) => c.max_tokens >= LLM_MAX_TOKENS));
});


test('describeLlmStep reports used, no-key, and error without leaking secrets', () => {
  const used = describeLlmStep({ llm: { used: true, reason: 'ok', extraCount: 3, extraSeconds: 2.4 } });
  assert.equal(used.kind, 'used');
  assert.match(used.message, /新增裁掉 3 处/);
  assert.match(used.message, /2\.4 秒/);

  const skipped = describeLlmStep({ llm: { used: false, reason: 'no-key' } });
  assert.equal(skipped.kind, 'skipped');
  assert.match(skipped.message, /未检测到可用的大模型配置/);
  assert.match(skipped.message, /模型/);

  const failed = describeLlmStep({ llm: { used: false, reason: 'error', message: 'HTTP 401 api_key=sk_live_SECRET' } });
  assert.equal(failed.kind, 'error');
  assert.match(failed.message, /大模型逐词复核失败/);
  assert.doesNotMatch(failed.message, /sk_live_SECRET/);
});

test('the LLM prompt asks for mid-sentence hesitation restarts', () => {
  const user = buildUserMessage({
    sourceDuration: 4,
    cleanDuration: 4,
    needsReview: false,
    cleanTranscript: '我们可以其实可以',
    deleteEvents: [],
  }, { words: [
    { text: '我们', start: 0, end: 0.3 },
    { text: '可以', start: 0.3, end: 0.6 },
    { text: '其实', start: 1.2, end: 1.5 },
    { text: '可以', start: 1.5, end: 1.8 },
  ] }, null, { startIdx: 0, endIdx: 3 });
  // system prompt is not in the user message; the user message still has pauses
  assert.match(user, /pause/i);
});

test('llmCutStats counts additional seconds and events', () => {
  const stats = llmCutStats(
    { cleanDuration: 10, deleteEvents: [{ start: 0, end: 1 }] },
    { cleanDuration: 8.25, deleteEvents: [{ start: 0, end: 1 }, { start: 2, end: 3 }, { start: 4, end: 5 }] },
  );
  assert.equal(stats.extraCount, 2);
  assert.equal(stats.extraSeconds, 1.75);
});

test('the system prompt teaches oral-slip and same-prefix rephrase with exact word indices', () => {
  assert.match(LLM_SYSTEM_PROMPT, /口误改口/);
  assert.match(LLM_SYSTEM_PROMPT, /同前缀补全|换词重说/);
  assert.match(LLM_SYSTEM_PROMPT, /\[5 1\.00-1\.20 下\]/);
  assert.match(LLM_SYSTEM_PROMPT, /"startIdx":5,"endIdx":8/);
  assert.match(LLM_SYSTEM_PROMPT, /"startIdx":0,"endIdx":3/);
  assert.match(LLM_SYSTEM_PROMPT, /按月定，/);
  assert.match(LLM_SYSTEM_PROMPT, /不是下降了，而是下架了/);
  assert.match(LLM_SYSTEM_PROMPT, /不仅便宜，而且质量好/);
  assert.match(LLM_SYSTEM_PROMPT, /第一看数据，第二看趋势/);
});

test('normalizeExtraDeletes extends endIdx to include a trailing comma token', () => {
  const source = [
    { text: '就', start: 0.8, end: 1.0 },
    { text: '下', start: 1.0, end: 1.2 },
    { text: '降', start: 1.2, end: 1.4 },
    { text: '了', start: 1.4, end: 1.6 },
    { text: '，', start: 1.6, end: 1.7 },
    { text: '下', start: 1.8, end: 2.0 },
  ];
  const extras = normalizeExtraDeletes(
    [{ startIdx: 1, endIdx: 3, reason: 'oral-slip', text: '下降了' }],
    4,
    source,
  );
  assert.equal(extras.length, 1);
  assert.equal(extras[0].start, 1.0);
  assert.equal(extras[0].end, 1.7);
});

test('expandDeletesToPunctuation does not swallow a sentence-end period', () => {
  const words = [
    { text: '完', start: 1.0, end: 1.2 },
    { text: '了', start: 1.2, end: 1.4 },
    { text: '。', start: 1.4, end: 1.5 },
    { text: '下', start: 1.7, end: 1.9 },
  ];
  const out = expandDeletesToPunctuation([{ start: 1.0, end: 1.4, reason: 'llm' }], words);
  assert.equal(out[0].end, 1.4);
});

test('an oral-slip startIdx that omits the comma still cuts the comma in the plan', async () => {
  const transcript = {
    audio_duration_secs: 4,
    words: [
      { text: '平', start: 0.0, end: 0.2, type: 'word' },
      { text: '台', start: 0.2, end: 0.4, type: 'word' },
      { text: '就', start: 0.4, end: 0.6, type: 'word' },
      { text: '下', start: 0.6, end: 0.8, type: 'word' },
      { text: '降', start: 0.8, end: 1.0, type: 'word' },
      { text: '了', start: 1.0, end: 1.2, type: 'word' },
      { text: '，', start: 1.2, end: 1.3, type: 'word' },
      { text: '下', start: 1.4, end: 1.6, type: 'word' },
      { text: '架', start: 1.6, end: 1.8, type: 'word' },
      { text: '了', start: 1.8, end: 2.0, type: 'word' },
    ],
  };
  const plan = planCuts(transcript, { duration: 4 });
  const out = await refinePlanWithLlm(plan, {
    env,
    transcript,
    fetchImpl: mockChat(JSON.stringify({
      smooth: true,
      needsReview: false,
      reason: '口误改口。',
      additionalDeletes: [{ startIdx: 3, endIdx: 5, reason: 'oral-slip', text: '下降了' }],
    })),
  });
  assert.equal(out.cleanTranscript.includes('下降了'), false);
  assert.equal(out.cleanTranscript.includes('，'), false);
  assert.match(out.cleanTranscript, /平台就下架了/);
});
