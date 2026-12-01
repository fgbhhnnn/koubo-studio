import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureFaceTrackSize, probeVideoDisplaySize, displaySizeFromProbeStream } from '../src/adu-runtime.mjs';

const SAMPLE = '/workspace/koubo-anchor-test/project/assets/talking-clean.mp4';

test('probeVideoDisplaySize reads the talking-head display size (16:9 sample)', async () => {
  const size = await probeVideoDisplaySize(SAMPLE);
  assert.ok(size, 'ffprobe should see talking-clean.mp4');
  assert.equal(size.width, 1920);
  assert.equal(size.height, 1080);
});

test('ensureFaceTrackSize fills missing width/height from the video file', async () => {
  const filled = await ensureFaceTrackSize({ mode: 'wide-fixed-fallback', cx: [0.5] }, SAMPLE);
  assert.equal(filled.width, 1920);
  assert.equal(filled.height, 1080);
  const kept = await ensureFaceTrackSize({ width: 1280, height: 720, mode: 'ok' }, SAMPLE);
  assert.equal(kept.width, 1280);
  assert.equal(kept.height, 720);
});

test('displaySizeFromProbeStream swaps 90/270 rotate and display-matrix', () => {
  assert.deepEqual(displaySizeFromProbeStream({ width: 1280, height: 720 }), { width: 1280, height: 720 });
  assert.deepEqual(displaySizeFromProbeStream({ width: 1280, height: 720, tags: { rotate: '90' } }), { width: 720, height: 1280 });
  assert.deepEqual(displaySizeFromProbeStream({ width: 1280, height: 720, tags: { rotate: '-90' } }), { width: 720, height: 1280 });
  assert.deepEqual(displaySizeFromProbeStream({ width: 1920, height: 1080, tags: { rotate: '180' } }), { width: 1920, height: 1080 });
  assert.deepEqual(displaySizeFromProbeStream({
    width: 1280, height: 720,
    side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }],
  }), { width: 720, height: 1280 });
  assert.equal(displaySizeFromProbeStream({ width: 0, height: 720 }), null);
});
