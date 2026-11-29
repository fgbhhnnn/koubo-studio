import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assignUnits,
  loadUnitsManifest,
  fillUnitSlots,
  sceneById,
  sourceTimeAt,
  outputTimeAt,
  CLASSIC_PACK_DIR,
  alignSlotCopy,
  locatePhrase,
  mapSpeechClock,
  retimeAssignedClip,
  revealSourceTime,
  slotRevealsFor,
  assertSlotReveals,
  motionWindowsAre1x,
} from '../index.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const manifest = loadUnitsManifest();

function wordsFrom(text, start, end) {
  const chars = [...text];
  const dt = (end - start) / chars.length;
  return chars.map((ch, i) => ({
    text: ch,
    start: Number((start + i * dt).toFixed(4)),
    end: Number((start + (i + 1) * dt).toFixed(4)),
    type: 'word',
  }));
}

test('reviewed typography reveal times still appear in the authored units', async () => {
  for (const scene of manifest.scenes) {
    const source = await readFile(join(CLASSIC_PACK_DIR, 'units', `${scene.id}.js`), 'utf8');
    assert.doesNotThrow(() => assertSlotReveals(scene, source));
    assert.ok(slotRevealsFor(scene).length > 0);
  }
});

test('locatePhrase finds a spoken span on the clean clock', () => {
  const words = wordsFrom('说实话，这个速度我自己都没有想到。', 3.64, 6.16);
  const hit = locatePhrase(words, '说实话，这个速度我自己都没有想到');
  assert.ok(hit);
  assert.ok(Math.abs(hit.start - 3.64) < 0.05, `start ${hit.start}`);
  assert.ok(hit.end <= 6.16 + 1e-6);
});

test('alignSlotCopy gives the first-revealed decompose title the first spoken clause', () => {
  const scene = sceneById(manifest, 'decompose-and-consolidate');
  const words = [
    ...wordsFrom('我的收益来源于三条路，第一条是付费咨询。', 15.6, 19.4),
    ...wordsFrom('第二条就是商单，像美团、剪映、豆。', 29.64, 33.0),
  ];
  const filled = fillUnitSlots(scene, words, { chapter: '02', label: '方法拆解' });
  const aligned = alignSlotCopy(scene, filled.values, words);
  assert.doesNotMatch(aligned['text-02'], /第二条就是商单/);
  assert.match(aligned['text-02'], /收益|三条路/);
});

test('retimeAssignedClip binds cues to spoken times and keeps motion at 1x', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const words = [
    ...wordsFrom('做AI自媒体不到一个月，我竟然变现了四位数。', 0, 3.5),
    ...wordsFrom('说实话，这个速度我自己都没有想到。', 4.4, 6.16),
    ...wordsFrom('一共发了七条视频，涨了两千多个粉。', 8.7, 11.0),
    ...wordsFrom('就拿我自己来说上个月也是这样收束。', 13.3, 15.5),
  ];
  const filled = fillUnitSlots(scene, words, { chapter: '01', label: '开场主张' });
  const timed = retimeAssignedClip(scene, { words }, filled, 0, 15.6);
  assert.ok(timed.clock, timed.bindError);
  assert.equal(timed.timing, 'cues');
  assert.ok(motionWindowsAre1x(timed.clock, 60));
  for (const [id, binding] of Object.entries(timed.bindings || {})) {
    const cue = timed.planned.cues.find((c) => c.id === id);
    const when = cue.outputFrame / 60;
    assert.ok(
      Math.abs(when - binding.at) <= 1 / 60 + 1e-6,
      `${id} output ${when} vs spoken ${binding.at}`,
    );
  }
});

test('阿杜 opening sample: later-sentence copy is not shown in the opening slot; cues stay 1x', async () => {
  const fixture = JSON.parse(await readFile(join(ROOT, 'fixtures', 'adu-opening-words.json'), 'utf8'));
  const { clips, skippedUnits } = assignUnits({
    words: fixture.words,
    cleanDuration: fixture.cleanDuration,
    template: { id: 'classic-performance' },
  });
  const unit01 = clips.find((c) => c.id === 'unit-01');
  const unit02 = clips.find((c) => c.id === 'unit-02');
  assert.ok(unit01, `expected unit-01, skips=${JSON.stringify(skippedUnits)}`);
  assert.ok(unit02, `expected unit-02, got ${clips.map((c) => c.id + ':' + c.unitId).join(',')}`);
  assert.equal(unit01.unitId, 'claim-into-container');
  assert.equal(unit02.unitId, 'decompose-and-consolidate');
  assert.ok(motionWindowsAre1x(unit01.clock, 60));
  assert.ok(motionWindowsAre1x(unit02.clock, 60));

  // alignSlotCopy (text assignment, not the clock) keeps the later sentence
  // out of the opening typography, which would otherwise appear at film ~15.73s.
  const leadText = unit02.slots['text-02'];
  assert.doesNotMatch(leadText, /第二条就是商单/);
  assert.match(leadText, /收益|三条路|我的/);

  const spokenSecond = locatePhrase(fixture.words, '第二条就是商单');
  assert.ok(spokenSecond);
  assert.ok(Math.abs(spokenSecond.start - 29.64) < 0.05, `fixture phrase start ${spokenSecond.start}`);
  // If a bound cue used that phrase, its output time must match the spoken start.
  for (const clip of [unit01, unit02]) {
    for (const [id, binding] of Object.entries(clip.bindings || {})) {
      if (!/第二条就是商单/.test(String(binding.phrase || ''))) continue;
      const cue = (clip.clock.cues || []).find((c) => c.id === id);
      if (!cue) continue;
      const when = clip.at + cue.outputFrame / 60;
      assert.ok(
        Math.abs(when - spokenSecond.start) <= 0.05 || when >= spokenSecond.start - 0.05,
        `cue ${id} at film ${when}, spoken ${spokenSecond.start}`,
      );
    }
  }
});

test('mapSpeechClock keeps typography events in pack order on the output clock', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const words = [
    ...wordsFrom('做AI自媒体不到一个月。', 0, 1.76),
    ...wordsFrom('说实话这个速度我自己都没有想到。', 3.64, 6.16),
    ...wordsFrom('一共发了七条视频。', 6.26, 7.7),
    ...wordsFrom('就拿我自己来说上个月。', 13.72, 15.6),
  ];
  const filled = fillUnitSlots(scene, words, { chapter: '01', label: '开场主张' });
  const clock = mapSpeechClock(scene, 15.6, { words, values: filled.values, at: 0 });
  const reveals = slotRevealsFor(scene).filter((s) => s.kind !== 'label').sort((a, b) => a.src - b.src);
  let last = -1;
  for (const slot of reveals) {
    const t = outputTimeAt(clock, slot.src, 0);
    if (t == null) continue;
    assert.ok(t >= last - 1e-9, `pack ${slot.src} mapped to ${t}, before previous ${last}`);
    last = t;
  }
});
