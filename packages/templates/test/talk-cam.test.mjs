import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  talkMediaSize,
  talkCamLayout,
  talkLiveNeedsLayout,
  layoutTalkLive,
  kouboFaceValue,
} from '../talk-live.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const libJs = readFileSync(join(root, '..', 'classic-performance', 'lib.js'), 'utf8');

test('talkMediaSize prefers loaded media pixels, then the face track, then 720×1280', () => {
  assert.deepEqual(talkMediaSize({ videoWidth: 1920, videoHeight: 1080 }, { width: 720, height: 1280 }), { w: 1920, h: 1080 });
  assert.deepEqual(talkMediaSize({ naturalWidth: 1080, naturalHeight: 1920 }, null), { w: 1080, h: 1920 });
  assert.deepEqual(talkMediaSize({ videoWidth: 0, videoHeight: 0 }, { width: 1920, height: 1080 }), { w: 1920, h: 1080 });
  assert.deepEqual(talkMediaSize({}, null), { w: 720, h: 1280 });
});

test('talkCamLayout keeps a 16:9 talking-head natural in a square round cam', () => {
  const layout = talkCamLayout(266, 266, 1920, 1080, { cx: .5, cy: .42, h: .28 }, 1);
  assert.ok(layout);
  assert.equal(layout.objectFit, 'cover');
  const ratio = layout.width / layout.height;
  assert.ok(Math.abs(ratio - 1920 / 1080) / (1920 / 1080) < 0.001, `ratio ${ratio}`);
  assert.ok(layout.width >= 266 && layout.height >= 266, 'cover must fill the box');
});

test('talkCamLayout keeps a 9:16 talking-head natural in a square round cam', () => {
  const layout = talkCamLayout(266, 266, 720, 1280, { cx: .5, cy: .42, h: .28 }, 1);
  assert.ok(layout);
  assert.equal(layout.objectFit, 'cover');
  const ratio = layout.width / layout.height;
  assert.ok(Math.abs(ratio - 720 / 1280) / (720 / 1280) < 0.001, `ratio ${ratio}`);
  assert.ok(layout.width >= 266 && layout.height >= 266);
});

test('legacy baked camAt (object-fit:fill, 720×1280 box) is rewritten to cover at the video aspect', () => {
  /* already-ingested lib.js sized a 16:9 file into a 9:16 box and stretched it */
  const style = {
    objectFit: 'fill',
    width: '266px',
    height: '472.9px',
    left: '0px',
    top: '-103.4px',
  };
  const box = {
    offsetWidth: 266,
    offsetHeight: 266,
    classList: { contains: (name) => name === 'cam' },
    parentElement: { _sm: 1 },
  };
  const v = {
    localName: 'video',
    tagName: 'VIDEO',
    videoWidth: 1920,
    videoHeight: 1080,
    style,
    closest: (sel) => (sel === '.cam' ? box : null),
    parentElement: box,
    ownerDocument: {
      defaultView: {
        CONFIG: {
          filmTime: 15,
          kouboFace: { width: 720, height: 1280, cx: [0.5], cy: [0.42], h: [0.28], t: [0] },
        },
      },
    },
  };
  assert.equal(talkLiveNeedsLayout(v, talkMediaSize(v, v.ownerDocument.defaultView.CONFIG.kouboFace)), true);
  assert.equal(layoutTalkLive(v), true);
  assert.equal(v.style.objectFit, 'cover');
  const iw = parseFloat(v.style.width), ih = parseFloat(v.style.height);
  const ratio = iw / ih;
  assert.ok(Math.abs(ratio - 1920 / 1080) / (1920 / 1080) < 0.001, `rewritten ratio ${ratio} from ${v.style.width}×${v.style.height}`);
  assert.ok(iw >= 266 && ih >= 266);
});

test('layoutTalkLive at k>0 is idempotent, cover, natural aspect, and never seeks or loads', () => {
  const style = {
    objectFit: 'cover',
    width: '743.1px',
    height: '418px',
    left: '-238.6px',
    top: '-26.6px',
    position: 'absolute',
  };
  const box = {
    offsetWidth: 266,
    offsetHeight: 266,
    classList: { contains: () => false },
    parentElement: { _sm: 1 },
  };
  let loads = 0, seeks = 0;
  const v = {
    videoWidth: 1920,
    videoHeight: 1080,
    style,
    _t: 15,
    set currentTime(value) { seeks += 1; this._t = value; },
    get currentTime() { return this._t; },
    load() { loads += 1; },
    closest: () => box,
    parentElement: box,
    ownerDocument: { defaultView: { CONFIG: { filmTime: 15, kouboFace: { width: 1920, height: 1080, cx: [0.5], cy: [0.42], h: [0.28], t: [0] } } } },
  };
  assert.equal(talkLiveNeedsLayout(v, { w: 1920, h: 1080 }), false);
  layoutTalkLive(v);
  layoutTalkLive(v);
  assert.equal(v.style.objectFit, 'cover');
  const ratio = parseFloat(v.style.width) / parseFloat(v.style.height);
  assert.ok(Math.abs(ratio - 1920 / 1080) / (1920 / 1080) < 0.001);
  assert.equal(v.style.width, layoutTalkLive(v) ? v.style.width : v.style.width);
  assert.equal(loads, 0);
  assert.equal(seeks, 0);
  assert.equal(v.currentTime, 15);
});

test('layoutTalkLive at k=0 clears leftover zoom styles so the phone cam is not cropped', () => {
  const style = {
    position: 'absolute',
    objectFit: 'cover',
    width: '743.1px',
    height: '418px',
    left: '-238.6px',
    top: '-26.6px',
    maxWidth: 'none',
  };
  const box = {
    offsetWidth: 460,
    offsetHeight: 740,
    classList: { contains: () => false },
    parentElement: { _sm: 0 },
  };
  const v = {
    videoWidth: 1920,
    videoHeight: 1080,
    style,
    closest: () => box,
    parentElement: box,
    ownerDocument: { defaultView: { CONFIG: { filmTime: 1.16, kouboFace: { width: 1920, height: 1080 } } } },
  };
  assert.equal(layoutTalkLive(v), true);
  assert.equal(v.style.position, '');
  assert.equal(v.style.width, '');
  assert.equal(v.style.height, '');
  assert.equal(v.style.objectFit, '');
  assert.equal(layoutTalkLive(v), false);
});

test('kouboFaceValue interpolates a sampled track and falls back when empty', () => {
  const track = { t: [0, 2], cx: [0.4, 0.6], cy: [0.3, 0.5], h: [0.2, 0.4] };
  const mid = kouboFaceValue(track, 1);
  assert.ok(Math.abs(mid.cx - 0.5) < 1e-9);
  assert.ok(Math.abs(mid.cy - 0.4) < 1e-9);
  assert.ok(Math.abs(mid.h - 0.3) < 1e-9);
  const missing = kouboFaceValue(null, 1);
  assert.deepEqual(missing, { cx: .5, cy: .42, h: .28 });
});

test('classic-performance lib.js uses real media size and object-fit:cover', () => {
  assert.match(libJs, /function talkFrameSize\(target\)/);
  assert.match(libJs, /target\.videoWidth \|\| target\.naturalWidth/);
  assert.match(libJs, /talkFrameSize\(target\)/);
  assert.match(libJs, /object-fit:cover/);
  assert.doesNotMatch(libJs, /object-fit:fill/);
});
