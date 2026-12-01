/**
 * Call the packaged 阿杜 Python pipeline from ingest/buildProject.
 * Failures are returned, never thrown into the talking-head path.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUnitCues, remapClipCues } from '@koubo/templates';
import { resolveKouboPython, pipelineCommand } from './python.mjs';

const CLASSIC_UNITS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', 'classic-performance', 'units');

function run(command, args, { timeout = 180_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, PYTHONNOUSERSITE: '1' } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, timeout);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

export async function probeVideoDisplaySize(file, env = process.env) {
  if (!file || !existsSync(file)) return null;
  const result = await run('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,duration,side_data_list:stream_tags=rotate',
    '-of', 'json',
    file,
  ], { env, timeout: 30_000 });
  if (!result.ok || !result.stdout) return null;
  try {
    const stream = (JSON.parse(result.stdout).streams || [{}])[0];
    return displaySizeFromProbeStream(stream);
  } catch {
    return null;
  }
}

/** Coded width/height, swapped when rotate or display-matrix is 90/270. */
export function displaySizeFromProbeStream(stream) {
  let width = Number.parseInt(stream?.width, 10) || 0;
  let height = Number.parseInt(stream?.height, 10) || 0;
  if (width <= 0 || height <= 0) return null;
  let angle = 0;
  const rotate = stream.tags?.rotate;
  if (rotate != null && String(rotate) !== '') {
    const n = Number(rotate);
    if (Number.isFinite(n)) angle = Math.abs(Math.round(n)) % 360;
  }
  if (!angle) {
    for (const item of stream.side_data_list || []) {
      if (item?.rotation == null) continue;
      const n = Number(item.rotation);
      if (!Number.isFinite(n)) continue;
      angle = Math.abs(Math.round(n)) % 360;
      break;
    }
  }
  if (angle === 90 || angle === 270) [width, height] = [height, width];
  return { width, height };
}

/** Fill face-track width/height from the talking-head file when ingest omitted them. */
export async function ensureFaceTrackSize(track, videoPath, env = process.env) {
  if (track && Number(track.width) > 0 && Number(track.height) > 0) return track;
  const size = await probeVideoDisplaySize(videoPath, env);
  if (!size) return track;
  return { ...(track || { mode: 'size-from-video' }), width: size.width, height: size.height };
}

export async function prepareTalkFace({ cleanVideo, outDir, env, sampleFps = 8 } = {}) {
  const resolved = resolveKouboPython({ env });
  const cmd = pipelineCommand(resolved, [
    'prepare-talk',
    '--video', cleanVideo,
    '--out', outDir,
    '--sample-fps', String(sampleFps),
    '--fps', '60',
  ]);
  if (!cmd) return { ok: false, reason: 'no-python', track: null };
  const result = await run(cmd.command, cmd.args, { env, timeout: 240_000 });
  const facePath = join(outDir, 'face.json');
  if (!result.ok || !existsSync(facePath)) {
    return { ok: false, reason: 'prepare-talk-failed', track: null };
  }
  const track = JSON.parse(await readFile(facePath, 'utf8'));
  const sized = await ensureFaceTrackSize(track, cleanVideo, env);
  if (sized && (sized.width !== track.width || sized.height !== track.height)) {
    await writeFile(facePath, `${JSON.stringify(sized, null, 2)}
`, 'utf8');
  }
  return { ok: true, reason: (sized || track).mode || 'ok', track: sized || track, source: resolved.source };
}

export async function loadUnitCues(unitId) {
  const file = join(CLASSIC_UNITS, `${unitId}.js`);
  if (!existsSync(file)) return [];
  return parseUnitCues(await readFile(file, 'utf8'));
}

export async function remapUnitsSfx(clips) {
  const events = [];
  const cache = new Map();
  for (const clip of clips || []) {
    if (!cache.has(clip.unitId)) cache.set(clip.unitId, await loadUnitCues(clip.unitId));
    events.push(...remapClipCues(clip, cache.get(clip.unitId)));
  }
  events.sort((a, b) => a.t - b.t);
  return events;
}

export async function mixUnitSfx({ events, duration, outPath, env } = {}) {
  const resolved = resolveKouboPython({ env });
  if (!events?.length) return { ok: false, reason: 'no-cues' };
  const cmdProbe = pipelineCommand(resolved, ['mix-sfx']);
  if (!cmdProbe) return { ok: false, reason: 'no-python' };
  const cuesPath = join(dirname(outPath), 'unit-sfx-cues.json');
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(cuesPath, JSON.stringify({ duration, events }, null, 2) + '\n', 'utf8');
  const cmd = pipelineCommand(resolved, ['mix-sfx', '--cues', cuesPath, '--out', outPath]);
  const result = await run(cmd.command, cmd.args, { env, timeout: 120_000 });
  if (!result.ok || !existsSync(outPath)) return { ok: false, reason: 'mix-sfx-failed' };
  return { ok: true, reason: 'ok', path: outPath, events: events.length };
}

export { resolveKouboPython, pipelineCommand };
