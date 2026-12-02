import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

/**
 * Build an ffmpeg filter_complex that keeps the given source ranges, in order.
 * Video and audio are trimmed and concatenated so lip-sync is preserved.
 *
 * @param {{start:number,end:number}[]} keeps
 * @param {{hasVideo?: boolean, hasAudio?: boolean}} [opts]
 */
/** Seconds of pad on each side of a keep range so a slightly late/early
 *  word timestamp is not clipped and hard cuts are less likely to click. */
export const DEFAULT_CUT_PAD = 0.012;
export const DEFAULT_AUDIO_FADE = 0.01;

function isSilenceGap(range, silences) {
  if (!silences?.length || !range) return false;
  return silences.some((s) => s
    && range.start >= (s.start ?? s[0]) - 1e-3
    && range.end <= (s.end ?? s[1]) + 1e-3);
}

/**
 * Expand keep ranges into the deleted gaps (never into a neighbour keep).
 * Do not pad into a silence-only gap: that would put dead air back at every
 * stutter cut (30ms on both sides = 60ms of the pause we just removed).
 */
export function padKeepRanges(keeps, { pad = DEFAULT_CUT_PAD, duration = Infinity, silences = [] } = {}) {
  const list = (keeps || [])
    .filter((k) => k && Number.isFinite(k.start) && Number.isFinite(k.end) && k.end > k.start)
    .sort((a, b) => a.start - b.start)
    .map((k) => ({ ...k }));
  const cap = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  return list.map((k, i) => {
    const prevEnd = i > 0 ? list[i - 1].end : 0;
    const nextStart = i + 1 < list.length ? list[i + 1].start : cap;
    const leadIsSilence = isSilenceGap({ start: Math.max(prevEnd, k.start - pad), end: k.start }, silences)
      || (k.start - prevEnd > 1e-4 && isSilenceGap({ start: prevEnd, end: k.start }, silences));
    const tailIsSilence = isSilenceGap({ start: k.end, end: Math.min(nextStart, k.end + pad) }, silences)
      || (nextStart - k.end > 1e-4 && isSilenceGap({ start: k.end, end: nextStart }, silences));
    const start = Math.max(prevEnd, 0, leadIsSilence ? k.start : k.start - pad);
    const end = Math.min(nextStart, cap, tailIsSilence ? k.end : k.end + pad);
    return { ...k, start, end: end > start ? end : k.end };
  });
}

export function buildFilterComplex(keeps, opts = {}) {
  const hasVideo = opts.hasVideo !== false;
  const hasAudio = opts.hasAudio !== false;
  const fade = Number.isFinite(opts.fade) ? Math.max(0, opts.fade) : 0;
  if (!keeps.length) throw new Error('裁切方案没有保留区间。');
  const parts = [];
  const concatPads = [];
  keeps.forEach((k, i) => {
    const start = k.start.toFixed(6);
    const end = k.end.toFixed(6);
    if (hasVideo) parts.push(`[0:v]trim=start=${start}:end=${end},setpts=PTS-STARTPTS[v${i}]`);
    if (hasAudio) {
      const dur = k.end - k.start;
      const fadeIn = fade > 0 ? Math.min(fade, Math.max(0, dur / 4)) : 0;
      const fadeOut = fadeIn;
      let a = `[0:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS`;
      if (fadeIn > 0.002) a += `,afade=t=in:st=0:d=${fadeIn.toFixed(4)}`;
      if (fadeOut > 0.002) a += `,afade=t=out:st=${Math.max(0, dur - fadeOut).toFixed(4)}:d=${fadeOut.toFixed(4)}`;
      parts.push(`${a}[a${i}]`);
    }
    if (hasVideo && hasAudio) concatPads.push(`[v${i}][a${i}]`);
    else if (hasVideo) concatPads.push(`[v${i}]`);
    else concatPads.push(`[a${i}]`);
  });
  const n = keeps.length;
  if (hasVideo && hasAudio) {
    parts.push(`${concatPads.join('')}concat=n=${n}:v=1:a=1[v][a]`);
  } else if (hasVideo) {
    parts.push(`${concatPads.join('')}concat=n=${n}:v=1:a=0[v]`);
  } else {
    parts.push(`${concatPads.join('')}concat=n=${n}:v=0:a=1[a]`);
  }
  return parts.join(';');
}

/**
 * Write a concat demuxer list as a fallback (re-encode still recommended).
 */
export function writeConcatList(keeps, sourcePath) {
  return keeps
    .map((k) => {
      const dur = (k.end - k.start).toFixed(6);
      return `file '${escapeConcatPath(sourcePath)}'\ninpoint ${k.start.toFixed(6)}\noutpoint ${k.end.toFixed(6)}\nduration ${dur}`;
    })
    .join('\n') + '\n';
}

function escapeConcatPath(p) {
  return String(p).replace(/'/g, "'\\''");
}

function run(cmd, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const err = new Error(`${cmd} 退出码 ${code}`);
        err.stderr = sanitizeFfmpeg(stderr);
        err.code = code;
        reject(err);
      }
    });
  });
}

function sanitizeFfmpeg(text) {
  return String(text || '')
    .replace(/sk_[a-zA-Z0-9]+/g, '[redacted]')
    .split('\n')
    .slice(-20)
    .join('\n');
}

async function probeStreams(input) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0',
    input,
  ]);
  const kinds = stdout.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  return { hasVideo: kinds.includes('video'), hasAudio: kinds.includes('audio') };
}

/**
 * Cut `input` to `output` using keep ranges. Re-encodes for accurate cuts.
 *
 * @param {{ input: string, output: string, keeps: {start:number,end:number}[], ffmpeg?: string }} opts
 */

/**
 * Detect quiet stretches in a media file (ffmpeg silencedetect).
 * Used to tighten Scribe word spans that swallowed a breath.
 *
 * @param {string} input
 * @param {{ noiseDb?: number, minDuration?: number, ffmpeg?: string }} [opts]
 * @returns {Promise<{start:number,end:number,duration:number}[]>}
 */
export async function detectAudioSilences(input, opts = {}) {
  const noiseDb = Number.isFinite(opts.noiseDb) ? opts.noiseDb : -25;
  const minDuration = Number.isFinite(opts.minDuration) ? opts.minDuration : 0.28;
  const { stderr } = await run(opts.ffmpeg || 'ffmpeg', [
    '-hide_banner', '-nostats',
    '-i', input,
    '-af', `silencedetect=noise=${noiseDb}dB:d=${minDuration}`,
    '-f', 'null', '-',
  ]);
  return parseSilencedetect(stderr);
}

export function parseSilencedetect(text) {
  const starts = [];
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const s = /silence_start:\s*([0-9.]+)/.exec(line);
    if (s) starts.push(Number(s[1]));
    const e = /silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/.exec(line);
    if (e) {
      const end = Number(e[1]);
      const duration = Number(e[2]);
      const start = starts.length ? starts.shift() : end - duration;
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        rows.push({ start, end, duration });
      }
    }
  }
  return rows;
}

export async function cutMedia(opts) {
  const { input, output, keeps } = opts;
  if (!keeps?.length) throw new Error('裁切方案没有保留区间。');
  const streams = await probeStreams(input);
  if (!streams.hasVideo && !streams.hasAudio) throw new Error('输入没有视频或音频流。');
  const silences = (opts.silences || opts.deletes || []).filter((d) => {
    const reason = String(d?.reason || d?.kind || '');
    return reason.includes('long-silence') || d?.kind === 'silence';
  });
  const padded = padKeepRanges(keeps, {
    pad: opts.pad ?? DEFAULT_CUT_PAD,
    duration: opts.duration,
    silences,
  });
  const filter = buildFilterComplex(padded, { ...streams, fade: opts.fade ?? DEFAULT_AUDIO_FADE });
  const args = ['-y', '-i', input, '-filter_complex', filter];
  if (streams.hasVideo) args.push('-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
  if (streams.hasAudio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '192k');
  args.push('-movflags', '+faststart', output);
  try {
    await run(opts.ffmpeg || 'ffmpeg', args);
  } catch (err) {
    err.message = `按方案裁切失败：${err.message}${err.stderr ? `\n${err.stderr}` : ''}`;
    throw err;
  }
  return { output, keeps: keeps.length, hasVideo: streams.hasVideo, hasAudio: streams.hasAudio };
}

export async function writeTempConcatList(keeps, sourcePath) {
  const dir = await mkdtemp(join(tmpdir(), 'koubo-cut-'));
  const list = join(dir, 'concat.txt');
  await writeFile(list, writeConcatList(keeps, sourcePath), 'utf8');
  return { dir, list, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
