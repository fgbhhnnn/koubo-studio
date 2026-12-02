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
  shrinkWordsBySilences,
  clampStretchedCjkWords,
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
  assert.ok(Math.abs(silence.start - (0.4 + DEFAULT_PLAN_OPTIONS.midKeepSilence)) < 0.05);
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


test('mid-sentence hesitation gaps are trimmed tighter than sentence-end pauses', () => {
  const plan = planCuts({
    audio_duration_secs: 6,
    words: [
      { text: '这', start: 0.2, end: 0.4, type: 'word' },
      { text: '个', start: 0.4, end: 0.55, type: 'word' },
      { text: '办', start: 1.05, end: 1.20, type: 'word' },
      { text: '法。', start: 1.20, end: 1.50, type: 'word' },
      { text: '下', start: 1.95, end: 2.10, type: 'word' },
      { text: '一', start: 2.10, end: 2.25, type: 'word' },
      { text: '句。', start: 2.25, end: 2.50, type: 'word' },
    ],
  }, { duration: 6 });
  const mid = plan.deletes.find((d) => String(d.reason).includes('long-silence') && d.start >= 0.55 && d.end <= 1.06);
  assert.ok(mid, '0.50s mid-sentence gap must be trimmed');
  assert.ok(Math.abs(mid.start - (0.55 + DEFAULT_PLAN_OPTIONS.midKeepSilence)) < 0.05);
  const afterPeriod = plan.deletes.filter((d) => String(d.reason).includes('long-silence') && d.start >= 1.5 && d.end <= 2.11);
  assert.equal(afterPeriod.length, 0, '0.45s after 。 stays as a natural sentence pause');
});

test('a 0.35s mid-sentence pause stays (natural rhythm, not a stutter)', () => {
  const plan = planCuts({
    audio_duration_secs: 3,
    words: [
      { text: '先', start: 0.2, end: 0.4, type: 'word' },
      { text: '把', start: 0.75, end: 0.95, type: 'word' },
    ],
  }, { duration: 3 });
  assert.equal(plan.deletes.filter((d) => d.start >= 0.2 && d.end <= 0.95).length, 0);
});

test('Scribe-stretched CJK tokens are clamped so a swallowed breath becomes a gap', () => {
  const words = [
    { text: '就', start: 1.0, end: 1.16, type: 'word' },
    { text: '么', start: 1.16, end: 1.82, type: 'word' },
    { text: '办', start: 1.82, end: 1.98, type: 'word' },
  ];
  const clamped = clampStretchedCjkWords(words);
  const mo = clamped[1];
  assert.ok(mo.end - mo.start <= DEFAULT_PLAN_OPTIONS.clampedCharWordDuration + 1e-9);
  assert.ok(mo.start > 1.16, 'leading breath is trimmed off the token');
  const plan = planCuts({ audio_duration_secs: 3, words }, { duration: 3 });
  const silence = plan.deletes.find((d) => String(d.reason).includes('long-silence'));
  assert.ok(silence, 'the breath pulled out of 么 must be trimmed');
  assert.match(plan.cleanTranscript, /就么办/);
});

test('audio silences shrink a word span that swallowed a breath without clipping the syllable', () => {
  const words = [
    { text: '说', start: 10.0, end: 10.70, type: 'word' },
    { text: '法', start: 10.70, end: 10.88, type: 'word' },
  ];
  const { words: tight, interior } = shrinkWordsBySilences(words, [{ start: 10.0, end: 10.48, duration: 0.48 }]);
  assert.ok(tight[0].start >= 10.45, `start moved to after the breath, got ${tight[0].start}`);
  assert.equal(tight[0].end, 10.70);
  assert.equal(tight[0].text, '说');
  assert.equal(interior.length, 0);
  const plan = planCuts(
    { audio_duration_secs: 12, words },
    { duration: 12, silences: [{ start: 10.0, end: 10.48, duration: 0.48 }] },
  );
  const silence = plan.deletes.find((d) => String(d.reason).includes('long-silence') && d.end <= 10.49);
  assert.ok(silence, 'the swallowed breath is cut');
  assert.ok(plan.cleanTranscript.includes('说法'));
});

test('oral slip 下降了，下架了 keeps the correction and drops the comma', () => {
  const { words, t } = charWords('平台单月就下降了，下架了一万四千部低质的AI短剧。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.equal(plan.cleanTranscript.includes('下降了'), false);
  assert.equal(plan.cleanTranscript.includes('下降了，'), false);
  assert.match(plan.cleanTranscript, /平台单月就下架了一万四千部低质的AI短剧/);
  assert.ok(
    plan.deletes.some((d) => String(d.reason).includes('oral-slip') || String(d.text).includes('下降')),
    `expected an oral-slip delete, got ${plan.deletes.map((d) => d.reason + ':' + d.text).join(' | ')}`,
  );
});

test('same-prefix rephrase 按月定，按月去收订阅费 keeps the complete wording', () => {
  const { words, t } = charWords('按月定，按月去收订阅费，这个就叫做VS Star。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.equal(plan.cleanTranscript.includes('按月定，'), false);
  assert.match(plan.cleanTranscript, /按月去收订阅费，这个就叫做VS/);
  assert.ok(plan.deletes.some((d) => String(d.reason).includes('false-start') || String(d.text).includes('按月定')));
});

test('same-prefix rephrase still matches when a hesitation splits 按月定', () => {
  const words = [
    { text: '按', start: 206.80, end: 206.84, type: 'word' },
    { text: '月', start: 206.84, end: 206.86, type: 'word' },
    { text: '定', start: 207.28, end: 207.48, type: 'word' },
    { text: '，', start: 207.94, end: 207.96, type: 'word' },
    { text: '按', start: 207.96, end: 208.16, type: 'word' },
    { text: '月', start: 208.16, end: 208.36, type: 'word' },
    { text: '去', start: 208.36, end: 208.54, type: 'word' },
    { text: '收', start: 208.54, end: 208.72, type: 'word' },
    { text: '订', start: 208.72, end: 208.86, type: 'word' },
    { text: '阅', start: 208.86, end: 209.04, type: 'word' },
    { text: '费', start: 209.04, end: 209.28, type: 'word' },
    { text: '，', start: 209.28, end: 209.30, type: 'word' },
    { text: '这', start: 209.42, end: 209.46, type: 'word' },
    { text: '个', start: 209.46, end: 209.56, type: 'word' },
  ];
  const plan = planCuts({ words, audio_duration_secs: 210 }, { duration: 210 });
  assert.equal(plan.cleanTranscript.includes('按月定，'), false);
  assert.match(plan.cleanTranscript, /按月去收订阅费，这个/);
});

test('deliberate contrast 不是下降了，而是下架了 is kept', () => {
  const { words, t } = charWords('不是下降了，而是下架了一万四千部。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /不是下降了，而是下架了一万四千部/);
});

test('deliberate progression 不仅便宜，而且质量好 is kept', () => {
  const { words, t } = charWords('不仅便宜，而且质量好。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /不仅便宜，而且质量好/);
});

test('deliberate listing 第一看数据，第二看趋势 is kept', () => {
  const { words, t } = charWords('第一看数据，第二看趋势。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /第一看数据，第二看趋势/);
});

test('parallel contrast 按月买，按年买 is kept', () => {
  const { words, t } = charWords('按月买，按年买都可以。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /按月买，按年买都可以/);
});

test('parallel contrast with leftover context 我们按月买，按年买也可以 is kept', () => {
  const { words, t } = charWords('我们按月买，按年买也可以。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /我们按月买，按年买也可以/);
});

test('rhetorical intensification 这个好，这个更好 is kept', () => {
  const { words, t } = charWords('这个好，这个更好。');
  const plan = planCuts({ words, audio_duration_secs: t + 0.4 }, { duration: t + 0.4 });
  assert.match(plan.cleanTranscript, /这个好，这个更好/);
});
