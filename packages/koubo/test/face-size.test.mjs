import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ensureFaceTrackSize, probeVideoDisplaySize, displaySizeFromProbeStream } from '../src/adu-runtime.mjs';

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve({ stdout, stderr }) : reject(new Error(stderr || String(code)))));
  });
}

async function withLandscapeClip(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'koubo-face-size-'));
  const file = join(dir, 'talk.mp4');
  try {
    await run('ffmpeg', [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:d=0.2:r=25',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      file,
    ]);
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('probeVideoDisplaySize reads a 16:9 talking-head display size', async () => {
  await withLandscapeClip(async (file) => {
    const size = await probeVideoDisplaySize(file);
    assert.ok(size, 'ffprobe should see the talking-head fixture');
    assert.equal(size.width, 1280);
    assert.equal(size.height, 720);
  });
});

test('ensureFaceTrackSize fills missing width/height from the video file', async () => {
  await withLandscapeClip(async (file) => {
    const filled = await ensureFaceTrackSize({ mode: 'wide-fixed-fallback', cx: [0.5] }, file);
    assert.equal(filled.width, 1280);
    assert.equal(filled.height, 720);
    const kept = await ensureFaceTrackSize({ width: 1920, height: 1080, mode: 'ok' }, file);
    assert.equal(kept.width, 1920);
    assert.equal(kept.height, 1080);
  });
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
