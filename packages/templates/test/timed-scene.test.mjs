/**
 * Unit tests for the JS port of adu-motion-video scripts/adapt_project.py
 * (phrase_time, cue_binding, timed_scene). Copyright (c) 2026 阿杜Next, MIT.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AdaptError,
  phraseTime,
  cueBinding,
  timedScene,
  tidy,
  frameOf,
  transcriptFromWords,
  loadUnitsManifest,
  sceneById,
  bindAndTimeScene,
  motionWindowsAre1x,
  sourceTimeAt,
  outputTimeAt,
  assignUnits,
  fillUnitSlots,
  unitBounds,
} from '../index.mjs';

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

test('tidy matches upstream alphanumeric folding', () => {
  assert.equal(tidy('把方法，装进 Skill'), '把方法装进skill');
  assert.equal(tidy('  Hello, World! '), 'helloworld');
});

test('phraseTime uses an exact line start', () => {
  const transcript = [
    { id: 'a', start: 1, end: 2, text: '第一句', words: wordsFrom('第一句', 1, 2) },
    { id: 'b', start: 3, end: 4, text: '第二句', words: wordsFrom('第二句', 3, 4) },
  ];
  assert.equal(phraseTime({ line: 'b' }, transcript, 0, 10), 3);
});

test('phraseTime locates a substring only when word timings exist', () => {
  const words = wordsFrom('新证据支持结论', 1, 2);
  const transcript = [{ id: 'a', start: 1, end: 2, text: '新证据支持结论', words }];
  const t = phraseTime({ phrase: '支持' }, transcript, 0, 4);
  const hit = words.find((w) => w.text === '支');
  assert.ok(Math.abs(t - hit.start) < 1e-6);
});

test('substring cue without word times is not estimated', () => {
  const transcript = [{ id: 'a', start: 1, end: 2, text: '新证据支持结论', words: [] }];
  assert.throws(
    () => phraseTime({ phrase: '支持' }, transcript, 0, 4),
    (err) => err instanceof AdaptError && /word timings/.test(err.message),
  );
});

test('cueBinding accepts exactly one of at, frame, phrase', () => {
  const transcript = [{ id: '1', start: 1.2, end: 2, text: '标题', words: wordsFrom('标题', 1.2, 2) }];
  assert.equal(cueBinding({ at: 1.5 }, transcript, 0, 4, 60, 'c'), 90);
  assert.equal(cueBinding({ frame: 42 }, transcript, 0, 4, 60, 'c'), 42);
  assert.equal(cueBinding({ phrase: '标题' }, transcript, 0, 4, 60, 'c'), frameOf(1.2, 60, 'p'));
  assert.throws(() => cueBinding({ at: 1, frame: 2 }, [], 0, 4, 60, 'c'), AdaptError);
});

test('timedScene keeps motion windows at source 1x and binds cue times', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const fps = 60;
  const native = scene.sourceEnd - scene.sourceStart;
  const outEnd = Math.round(native * fps);
  const planned = timedScene(
    scene,
    {
      cues: {
        container: { at: 4.8 },
        // proof + response share action-03; keep the pack's 1x spacing.
        proof: { at: 8.9 },
        response: { at: 8.9 + (13.2 - 8.566) },
      },
    },
    { outputStart: 0, outputEnd: outEnd, fps, srcFps: fps, transcript: [] },
  );
  assert.equal(planned.fidelity, 'motion-windows');
  assert.ok(motionWindowsAre1x(planned.clock, fps));
  for (const w of planned.motionWindows) {
    const src = w.sourceEnd - w.sourceStart;
    const out = (w.outputEndFrame - w.outputStartFrame) / fps;
    assert.ok(Math.abs(out - src) <= 1 / fps + 1e-9, `${w.ids} ${out} vs ${src}`);
    assert.equal(w.speed, 'source-1x');
  }
  const container = planned.cues.find((c) => c.id === 'container');
  assert.equal(container.outputFrame, frameOf(4.8, fps, 'c'));
  assert.equal(planned.voiceClock, 'output');
  assert.equal(planned.sceneClock, 'source-via-knots');
});

test('timedScene rejects motion-window compression when spoken cues are too tight', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const fps = 60;
  const outEnd = Math.round((scene.sourceEnd - scene.sourceStart) * fps);
  // action-03 is 8.3–14.85 and contains both proof (8.566) and response (13.2).
  // Pinning those two cues 0.2s apart would change the window duration.
  assert.throws(
    () => timedScene(
      scene,
      { cues: { container: { at: 4.8 }, proof: { at: 8.5 }, response: { at: 8.7 } } },
      { outputStart: 0, outputEnd: outEnd, fps, srcFps: fps, transcript: [] },
    ),
    (err) => err instanceof AdaptError && /action speed|action duration|choreography|overlap|cannot fit/i.test(err.message),
  );
});

test('required cues must be bound', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const fps = 60;
  const outEnd = Math.round((scene.sourceEnd - scene.sourceStart) * fps);
  assert.throws(
    () => timedScene(scene, { cues: { container: { at: 5 } } }, { outputStart: 0, outputEnd: outEnd, fps, srcFps: fps }),
    (err) => err instanceof AdaptError && /Bind semantic cue/.test(err.message),
  );
});

test('classic-performance manifest restored cues and hashes stay consistent', () => {
  assert.equal(manifest.derivedFrom.includes('classic-performance/1.0.0'), true);
  assert.equal(manifest.requireMotionWindows, true);
  for (const scene of manifest.scenes) {
    assert.ok(scene.cues?.length >= 3, scene.id);
    assert.ok(scene.motionWindows?.length);
    assert.ok(scene.semanticUse);
    assert.equal(scene.source.start, scene.sourceStart);
    assert.equal(scene.source.end, scene.sourceEnd);
    assert.match(scene.sourceBlockSha256, /^[a-f0-9]{64}$/);
  }
});

test('bindAndTimeScene lands bound cues on spoken word times and does not scale motion', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const words = [
    ...wordsFrom('做AI自媒体不到一个月，我竟然变现了四位数。', 0, 3.5),
    ...wordsFrom('说实话，这个速度我自己都没有想到。', 4.4, 6.16),
    ...wordsFrom('一共发了七条视频，涨了两千多个粉。', 8.7, 11.0),
    ...wordsFrom('就拿我自己来说上个月也是这样收束。', 13.3, 15.5),
  ];
  const filled = fillUnitSlots(scene, words, { chapter: '01', label: '开场主张' });
  const bound = bindAndTimeScene(scene, { words, values: filled.values, inputs: filled.inputs, at: 0, outDur: 15.6 });
  assert.equal(bound.ok, true, bound.reason);
  assert.ok(motionWindowsAre1x(bound.clock, 60));
  for (const [id, binding] of Object.entries(bound.bindings)) {
    const cue = bound.planned.cues.find((c) => c.id === id);
    const local = cue.outputFrame / 60;
    assert.ok(
      Math.abs(local - binding.at) <= 1 / 60 + 1e-6,
      `${id} output ${local} vs spoken ${binding.at}`,
    );
  }
});

test('assignUnits records a skip instead of inventing cue times when a unit cannot fit', () => {
  // A beat long enough for minFrames but with all speech crammed into 0.4s
  // so required cue spacing cannot keep 1x motion windows.
  const burst = wordsFrom('主张方法证据结论收束说明再补一句让时长够用。', 0.05, 0.45);
  const pad = wordsFrom('后面这些字只是把片子拉到最短动作窗以上并没有新的关键词落点。', 14.2, 16.0);
  const scene = sceneById(manifest, 'claim-into-container');
  const bound = bindAndTimeScene(scene, {
    words: [...burst, ...pad],
    values: {},
    inputs: {},
    at: 0,
    outDur: unitBounds(scene).minDuration,
  });
  // Either skip (ok false) or succeed with later pad sentences — never stretch windows.
  if (bound.ok) assert.ok(motionWindowsAre1x(bound.clock, 60), 'succeeded but scaled motion');
  else assert.match(bound.reason, /action|fit|Bind semantic|choreography|overlap|outside|window/i);
});

test('unit-page clock mapping is invertible on knots', () => {
  const scene = sceneById(manifest, 'claim-into-container');
  const planned = timedScene(
    scene,
    { cues: { container: { at: 5.0 }, proof: { at: 9.2 }, response: { at: 9.2 + (13.2 - 8.566) } } },
    { outputStart: 0, outputEnd: frameOf(15.6, 60, 'd'), fps: 60, srcFps: 60 },
  );
  for (const cue of planned.cues) {
    const t = cue.outputFrame / 60;
    const src = sourceTimeAt(planned.clock, t);
    assert.ok(Math.abs(src - cue.sourceAt) < 0.03, `${cue.id} src ${src} vs ${cue.sourceAt}`);
    const back = outputTimeAt(planned.clock, cue.sourceAt, 0);
    assert.ok(Math.abs(back - t) < 0.03, `${cue.id} out ${back} vs ${t}`);
  }
});
