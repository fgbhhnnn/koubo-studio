import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  planCuts,
  normalizeWords,
  keepRangesFromDeletes,
  mapSourceTimeToClean,
  mapWordsToClean,
  groupSentences,
  similarity,
  recomputePlanFromDeletes,
  retakeSimilar,
  DEFAULT_PLAN_OPTIONS,
} from '../src/plan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(await readFile(join(here, 'fixtures', 'transcript.json'), 'utf8'));
const messy = JSON.parse(await readFile(join(here, 'fixtures', 'transcript-messy.json'), 'utf8'));

test('normalizeWords drops spacing and keeps word timestamps', () => {
  const words = normalizeWords(fixture);
  assert.equal(words.some((w) => w.type === 'spacing' || w.text === ' '), false);
  assert.equal(words[0].text, '嗯');
  assert.ok(words.length < fixture.words.length);
});

test('0.3–0.5s natural pauses stay in a keep range', () => {
  const plan = planCuts({
    audio_duration_secs: 4,
    words: [
      { text: '先', start: 0.2, end: 0.4, type: 'word' },
      { text: '把', start: 0.75, end: 0.95, type: 'word' },
      { text: '方法', start: 1.30, end: 1.70, type: 'word' },
      { text: '讲完。', start: 2.05, end: 2.50, type: 'word' },
    ],
  }, { duration: 4 });
  // gaps are 0.35s — all natural, none should be cut between words
  const mid = plan.deletes.filter((d) => d.start >= 0.2 && d.end <= 2.5);
  assert.equal(mid.length, 0);
  assert.ok(plan.keeps.some((k) => k.start <= 0.2 && k.end >= 2.5) || (plan.keeps[0].start <= 0.2 && plan.keeps[plan.keeps.length - 1].end >= 2.5));
  // a single keep should cover the whole spoken span
  const spoken = plan.keeps.filter((k) => k.end > 0.2 && k.start < 2.5);
  assert.equal(spoken.length, 1);
  assert.match(plan.cleanTranscript, /先把方法讲完/);
});

test('fills 嗯/啊/呃 are deleted, repeated 这个 keeps one, repeated sentence drops the first', () => {
  const plan = planCuts(fixture, { duration: 16 });
  const events = plan.deleteEvents || plan.deletes;
  const texts = (reason) => events.filter((d) => String(d.reason).includes(reason) || d.kind === reason).map((d) => d.text || '');
  assert.ok(texts('filler').some((t) => t.includes('嗯')));
  assert.ok(texts('filler').some((t) => t.includes('啊')));
  assert.ok(texts('filler').some((t) => t.includes('呃')));
  assert.ok(events.some((d) => String(d.reason).includes('repeat-word') && String(d.text).includes('这个')));
  assert.ok(events.some((d) => String(d.reason).includes('repeat-sentence')));
  assert.match(plan.cleanTranscript, /今天我们来讲这个方法/);
  assert.equal(plan.cleanTranscript.includes('嗯'), false);
  assert.equal(plan.needsReview, false);
  // The earlier copy of the sentence is gone; the later one remains.
  const todays = (plan.words || []).filter((w) => w.text === '今天');
  assert.equal(todays.length, 1);
});

test('long dead silence is trimmed to a short natural pause', () => {
  const plan = planCuts(fixture, { duration: 16 });
  // Gap from 方法。 end 5.45 to 先 start 8.20 is 2.75s > 0.55; keep 0.24s then cut the rest
  const silence = plan.deletes.find((d) => String(d.reason).includes('long-silence') && d.start >= 5.4 && d.end <= 8.21);
  assert.ok(silence, 'the 2.7s gap must be trimmed');
  assert.ok(Math.abs(silence.start - (5.45 + DEFAULT_PLAN_OPTIONS.keepSilence)) < 0.05);
  assert.ok(Math.abs(silence.end - 8.20) < 0.05);
});

test('keepRangesFromDeletes inverts deletes and maps words onto the clean timeline', () => {
  const deletes = [
    { start: 1, end: 2, reason: 'filler' },
    { start: 4, end: 5, reason: 'silence' },
  ];
  const keeps = keepRangesFromDeletes(deletes, 6);
  assert.deepEqual(keeps.map((k) => [k.start, k.end]), [[0, 1], [2, 4], [5, 6]]);
  assert.equal(mapSourceTimeToClean(keeps, 0.5), 0.5);
  assert.equal(mapSourceTimeToClean(keeps, 2.5), 1.5);
  assert.equal(mapSourceTimeToClean(keeps, 5.5), 3.5);
  const mapped = mapWordsToClean(
    [{ text: 'A', start: 0.2, end: 0.8, type: 'word' }, { text: 'B', start: 2.1, end: 2.4, type: 'word' }],
    keeps,
  );
  assert.equal(mapped[0].start, 0.2);
  assert.ok(Math.abs(mapped[1].start - 1.1) < 1e-9);
});

test('groupSentences does not split on a 0.4s pause', () => {
  const words = [
    { text: '先', start: 0, end: 0.2, type: 'word' },
    { text: '走', start: 0.6, end: 0.8, type: 'word' },
  ];
  const groups = groupSentences(words, { naturalPauseMax: 0.5 });
  assert.equal(groups.length, 1);
});

test('messy repeated takes are still cut and only flagged for review', () => {
  const plan = planCuts(messy, { duration: 20, messyFlagMinDeletes: 6, messyDeleteWordRatio: 0.3 });
  assert.equal(plan.needsReview, true);
  assert.ok(plan.flags.some((f) => f.type === 'messy-logic'));
  assert.ok(plan.deletes.some((d) => /repeat-sentence|repeat-word/.test(String(d.reason))));
  assert.equal(plan.cleanTranscript, '这是第一句。这是第二句。这是第三句。这是第四句。这是第五句。这是第六句。最后一句。');
  assert.equal((plan.words || []).filter((w) => w.text.includes('第一句')).length, 1);
});

test('similarity treats a restart of the same line as close', () => {
  assert.ok(similarity('今天我们来讲这个方法', '今天我们来讲这个方法。') >= 0.9);
});

test('zero-duration STT tokens stay in the clean transcript', () => {
  const plan = planCuts({
    audio_duration_secs: 2,
    words: [
      { text: '视', start: 0.2, end: 0.4, type: 'word' },
      { text: '频', start: 0.4, end: 0.4, type: 'word' },
      { text: '好', start: 0.6, end: 0.9, type: 'word' },
    ],
  }, { duration: 2 });
  assert.match(plan.cleanTranscript, /视频好/);
});

function charWords(text, t0 = 0, dur = 0.12, gap = 0.03) {
  const words = [];
  let t = t0;
  for (const ch of [...text]) {
    if (ch === ' ' || ch === '|') {
      t += ch === '|' ? 0 : 0.4;
      continue;
    }
    words.push({ text: ch, start: Number(t.toFixed(3)), end: Number((t + dur).toFixed(3)), type: 'word' });
    t += dur + gap;
  }
  return { words, t };
}

test('Chinese character-split Scribe tokens catch 就是就是 stutters', () => {
  const { words, t } = charWords('就是就是今天开始');
  const plan = planCuts({ words, audio_duration_secs: t + 0.5 }, { duration: t + 0.5 });
  assert.ok(plan.deletes.some((d) => String(d.reason).includes('repeat-word')));
  assert.equal(plan.cleanTranscript.includes('就是就是'), false);
  assert.match(plan.cleanTranscript, /就是今天开始/);
});

test('hesitation 那个 matches across 那+个 when it is a stall', () => {
  const lead = charWords('好的', 0);
  // isolated stall after a pause
  const stall = charWords('那个', lead.t + 0.4);
  const rest = charWords('我们开始', stall.t + 0.5);
  const words = [...lead.words, ...stall.words, ...rest.words];
  const duration = rest.t + 0.5;
  const plan = planCuts({ words, audio_duration_secs: duration }, { duration });
  assert.ok(plan.deletes.some((d) => String(d.reason).includes('filler') && String(d.text).includes('那')));
  assert.equal(plan.cleanTranscript.includes('那个'), false);
  assert.match(plan.cleanTranscript, /好的我们开始/);
});

test('false starts longer than 4 Chinese characters are cut', () => {
  const first = charWords('今天我们来讲这个');
  const second = charWords('今天我们来讲这个方法', first.t + 0.8);
  const words = [...first.words, ...second.words];
  const duration = second.t + 0.5;
  const plan = planCuts({ words, audio_duration_secs: duration }, { duration });
  assert.ok(plan.deletes.some((d) => String(d.reason).includes('false-start') || String(d.reason).includes('repeat')));
  assert.equal((plan.cleanTranscript.match(/今天我们来讲这个/g) || []).length, 1);
  assert.match(plan.cleanTranscript, /今天我们来讲这个方法/);
});

test('NG retakes with a >1.8s pause, a 不对 cue, and slight rephrasing keep the last take', () => {
  const take1 = charWords('今天我们来讲这个方法', 0);
  const cue = charWords('不对', take1.t + 0.3);
  const take2 = charWords('今天我们来讲这个办法', cue.t + 2.5);
  const words = [...take1.words, ...cue.words, ...take2.words];
  const duration = take2.t + 0.5;
  const plan = planCuts({ words, audio_duration_secs: duration }, { duration });
  assert.ok(plan.deletes.some((d) => String(d.reason).includes('repeat-sentence') || String(d.reason).includes('false-start')));
  assert.ok(plan.deletes.some((d) => String(d.text).includes('不对') || String(d.reason).includes('retake-cue')));
  assert.match(plan.cleanTranscript, /今天我们来讲这个办法/);
  assert.equal(plan.cleanTranscript.includes('今天我们来讲这个方法'), false);
});

test('three takes in a row keep only the last complete take', () => {
  const a = charWords('我想讲一下收益来源', 0);
  const b = charWords('我想讲一下收益来源', a.t + 0.6);
  const c = charWords('我想讲一下收益来源', b.t + 0.6);
  const words = [...a.words, ...b.words, ...c.words];
  const duration = c.t + 0.5;
  const plan = planCuts({ words, audio_duration_secs: duration }, { duration });
  assert.equal((plan.cleanTranscript.match(/我想讲一下收益来源/g) || []).length, 1);
});

test('recomputePlanFromDeletes re-trims silence left by a new mid-span delete', () => {
  const words = [
    { text: '先', start: 0.2, end: 0.4, type: 'word' },
    { text: '嗯嗯嗯', start: 0.55, end: 0.8, type: 'word' },
    { text: '走', start: 1.2, end: 1.4, type: 'word' },
  ];
  const plan = planCuts({ words, audio_duration_secs: 2 }, { duration: 2 });
  // Force a mid delete that opens a 0.8s hole (0.4 → 1.2)
  const next = recomputePlanFromDeletes(plan, [
    ...(plan.deleteEvents || []),
    { start: 0.55, end: 0.8, reason: 'llm', kind: 'llm', text: '嗯嗯嗯' },
  ], words);
  const events = next.deleteEvents || next.deletes;
  const silence = events.find((d) => String(d.reason) === 'long-silence' && d.start >= 0.4 && d.end <= 1.21);
  assert.ok(silence, 'the hole left by the extra delete must be silence-trimmed');
  assert.ok(Math.abs(silence.start - (0.4 + DEFAULT_PLAN_OPTIONS.keepSilence)) < 0.05);
});

test('retakeSimilar accepts a shared-prefix rephrase', () => {
  assert.ok(retakeSimilar('今天我们来讲这个方法', '今天我们来讲这个办法', 0.75));
});

test('clean speech with only natural pauses is not over-cut', () => {
  const plan = planCuts({
    audio_duration_secs: 4,
    words: [
      { text: '先', start: 0.2, end: 0.4, type: 'word' },
      { text: '把', start: 0.75, end: 0.95, type: 'word' },
      { text: '方法', start: 1.30, end: 1.70, type: 'word' },
      { text: '讲完。', start: 2.05, end: 2.50, type: 'word' },
    ],
  }, { duration: 4 });
  assert.equal(plan.deletes.filter((d) => d.start >= 0.2 && d.end <= 2.5).length, 0);
  assert.equal(plan.cleanTranscript, '先把方法讲完。');
});

test('a one-character false start before the same word (解，解决) is cut', () => {
  const words = [
    { text: '并', start: 0.0, end: 0.1, type: 'word' },
    { text: '且', start: 0.1, end: 0.2, type: 'word' },
    { text: '，', start: 0.25, end: 0.3, type: 'word' },
    { text: '解', start: 0.3, end: 0.32, type: 'word' },
    { text: '，', start: 0.64, end: 0.66, type: 'word' },
    { text: '解', start: 0.66, end: 0.84, type: 'word' },
    { text: '决', start: 0.86, end: 1.0, type: 'word' },
    { text: '他', start: 1.0, end: 1.14, type: 'word' },
  ];
  const plan = planCuts({ words, audio_duration_secs: 1.5 }, { duration: 1.5 });
  assert.equal(plan.cleanTranscript.includes('解，解决'), false);
  assert.match(plan.cleanTranscript, /解决他/);
});
