import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { buildFilterComplex, cutMedia, writeConcatList, padKeepRanges, DEFAULT_CUT_PAD, parseSilencedetect } from '../src/cut.mjs';

test('buildFilterComplex concatenates keep ranges for A/V', () => {
  const filter = buildFilterComplex([{ start: 0, end: 0.5 }, { start: 1.5, end: 2 }], { hasVideo: true, hasAudio: true });
  assert.match(filter, /trim=start=0\.000000:end=0\.500000/);
  assert.match(filter, /atrim=start=1\.500000:end=2\.000000/);
  assert.match(filter, /concat=n=2:v=1:a=1\[v\]\[a\]/);
});

test('writeConcatList emits inpoint/outpoint pairs', () => {
  const list = writeConcatList([{ start: 1, end: 2 }], '/tmp/a.mp4');
  assert.match(list, /inpoint 1\.000000/);
  assert.match(list, /outpoint 2\.000000/);
});

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(stderr || String(code))));
  });
}

test('cutMedia keeps the selected ranges of a short synthetic clip', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'koubo-cut-test-'));
  const src = join(dir, 'src.mp4');
  const out = join(dir, 'out.mp4');
  try {
    await run('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=3:r=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', src,
    ]);
    await cutMedia({
      input: src,
      output: out,
      keeps: [{ start: 0, end: 0.5 }, { start: 2.0, end: 2.5 }],
    });
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nk=1:nw=1', out]);
    const dur = parseFloat(stdout);
    assert.ok(dur > 0.85 && dur < 1.25, `expected ~1s, got ${dur}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('padKeepRanges adds a tiny pad into the deleted gap and never overlaps a neighbour', () => {
  const pad = 0.03;
  const padded = padKeepRanges(
    [{ start: 1, end: 2 }, { start: 3, end: 4 }],
    { pad, duration: 5 },
  );
  assert.equal(padded[0].start, 1 - pad);
  assert.ok(Math.abs(padded[0].end - (2 + pad)) < 1e-9);
  assert.ok(Math.abs(padded[1].start - (3 - pad)) < 1e-9);
  assert.ok(padded[0].end <= padded[1].start + 1e-9);
  assert.equal(padded[1].end, 4 + pad);
  assert.ok(DEFAULT_CUT_PAD <= 0.02, 'default pad stays small so silence is not put back');
});

test('padKeepRanges does not pad into a silence-only gap', () => {
  const padded = padKeepRanges(
    [{ start: 1, end: 2 }, { start: 2.4, end: 3.4 }],
    { pad: 0.03, duration: 5, silences: [{ start: 2, end: 2.4, reason: 'long-silence', kind: 'silence' }] },
  );
  assert.equal(padded[0].end, 2);
  assert.equal(padded[1].start, 2.4);
  // leading/trailing edges that are not silence still pad
  assert.ok(Math.abs(padded[0].start - 0.97) < 1e-9);
  assert.ok(Math.abs(padded[1].end - 3.43) < 1e-9);
});

test('buildFilterComplex can add a short audio fade at each cut', () => {
  const filter = buildFilterComplex([{ start: 0, end: 0.5 }], { hasVideo: false, hasAudio: true, fade: 0.01 });
  assert.match(filter, /afade=t=in:st=0:d=0\.0100/);
  assert.match(filter, /afade=t=out:st=0\.4900:d=0\.0100/);
});

test('parseSilencedetect reads ffmpeg silence_start/end lines', () => {
  const rows = parseSilencedetect(`
[silencedetect @ 0] silence_start: 1.20
[silencedetect @ 0] silence_end: 1.80 | silence_duration: 0.60
[silencedetect @ 0] silence_start: 4.00
[silencedetect @ 0] silence_end: 4.40 | silence_duration: 0.40
`);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].start, 1.2);
  assert.equal(rows[0].end, 1.8);
  assert.equal(rows[1].duration, 0.4);
});
