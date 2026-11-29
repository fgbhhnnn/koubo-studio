/**
 * Knot-based scene retiming, ported from adu-motion-video
 * `scripts/adapt_project.py` (timed_scene, cue_binding, phrase_time,
 * motion_windows, unique_knots).
 *
 * Copyright (c) 2026 阿杜Next
 * Licensed under the MIT License (see packages/templates/classic-performance/LICENSE
 * and https://github.com/adunext/adu-motion-video).
 *
 * The pack runtime consumes each scene's knots to call the original scene
 * on a source clock, while talking-head footage and subtitles always use
 * the output clock. Protected motion windows stay source-1x; only hold /
 * inter-window gaps flex. Required semantic cues must be bound to a new
 * spoken word, line, or explicit time — never guessed from sentence-only
 * captions, and never filled in with the pack's demo times.
 */

export class AdaptError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AdaptError';
  }
}

function require(condition, message) {
  if (!condition) throw new AdaptError(message);
}

export function number(value, name, { positive = false } = {}) {
  require(typeof value === 'number' && Number.isFinite(value), `${name} must be a number`);
  if (positive) require(value > 0, `${name} must be positive`);
  return value;
}

export function integer(value, name, { minimum = 0 } = {}) {
  const x = number(value, name);
  require(Number.isInteger(x) && x >= minimum, `${name} must be an integer >= ${minimum}`);
  return x;
}

export function frameOf(seconds, fps, name) {
  return Math.floor(number(seconds, name) * fps + 0.5);
}

/** Match Python unicodedata.normalize('NFKC') + casefold + isalnum(). */
export function tidy(text) {
  return [...String(text ?? '').normalize('NFKC')]
    .filter((ch) => /\p{L}|\p{N}/u.test(ch))
    .join('')
    .toLowerCase();
}

export function interpolate(x, points) {
  const sources = points.map((p) => p[0]);
  let idx = sources.findIndex((s) => s > x);
  if (idx < 0) idx = points.length;
  if (idx <= 0) return points[0][1];
  if (idx >= points.length) return points[points.length - 1][1];
  const a = points[idx - 1];
  const b = points[idx];
  return a[1] + (x - a[0]) * (b[1] - a[1]) / (b[0] - a[0]);
}

/**
 * Resolve a phrase or line id to a start time on the transcript clock.
 * A substring match requires word timings — never estimated from a line span.
 */
export function phraseTime(binding, transcript, start, end) {
  const phrase = binding.phrase;
  const lineId = binding.line;
  require(Boolean(phrase) !== Boolean(lineId), 'Cue binding needs exactly one of phrase or line');
  let candidates = [];
  if (lineId) {
    candidates = (transcript || [])
      .filter((row) => String(row.id) === String(lineId) && start - 0.5 <= row.start && row.start < end + 0.5)
      .map((row) => row.start);
  } else {
    const target = tidy(String(phrase));
    require(Boolean(target), 'Cue phrase is empty after punctuation removal');
    for (const row of transcript || []) {
      if (!(start - 0.5 <= row.start && row.start < end + 0.5)) continue;
      const whole = tidy(row.text);
      if (whole === target) {
        candidates.push(row.start);
        continue;
      }
      const words = row.words || [];
      if (!words.length) {
        if (whole.includes(target)) {
          throw new AdaptError(
            `'${phrase}' is inside subtitle '${row.text}' but only line timing exists; provide word timings or an explicit at`,
          );
        }
        continue;
      }
      let joined = '';
      const starts = new Map();
      for (const word of words) {
        starts.set(joined.length, word.start);
        joined += tidy(word.text);
      }
      let pos = joined.indexOf(target);
      while (pos >= 0) {
        if (starts.has(pos)) candidates.push(starts.get(pos));
        pos = joined.indexOf(target, pos + 1);
      }
    }
  }
  const occurrence = binding.occurrence;
  if (occurrence != null) {
    require(Number.isInteger(occurrence) && occurrence >= 1, 'occurrence must be a 1-based integer');
    require(
      candidates.length >= occurrence,
      `Phrase/line has only ${candidates.length} timed matches, occurrence=${occurrence}`,
    );
    return candidates[occurrence - 1];
  }
  require(
    candidates.length === 1,
    `Phrase/line needs exactly one timed match within scene; found ${candidates.length}. Set occurrence or explicit at`,
  );
  return candidates[0];
}


/** All start times at which `binding.phrase` or `binding.line` occurs in range. */
export function listPhraseTimes(binding, transcript, start, end) {
  const phrase = binding.phrase;
  const lineId = binding.line;
  require(Boolean(phrase) !== Boolean(lineId), 'Cue binding needs exactly one of phrase or line');
  const candidates = [];
  if (lineId) {
    for (const row of transcript || []) {
      if (String(row.id) === String(lineId) && start - 0.5 <= row.start && row.start < end + 0.5) {
        candidates.push(row.start);
      }
    }
    return candidates;
  }
  const target = tidy(String(phrase));
  if (!target) return [];
  for (const row of transcript || []) {
    if (!(start - 0.5 <= row.start && row.start < end + 0.5)) continue;
    const whole = tidy(row.text);
    if (whole === target) {
      candidates.push(row.start);
      continue;
    }
    const words = row.words || [];
    if (!words.length) {
      if (whole.includes(target)) {
        throw new AdaptError(
          `'${phrase}' is inside subtitle '${row.text}' but only line timing exists; provide word timings or an explicit at`,
        );
      }
      continue;
    }
    let joined = '';
    const starts = new Map();
    for (const word of words) {
      starts.set(joined.length, word.start);
      joined += tidy(word.text);
    }
    let pos = joined.indexOf(target);
    while (pos >= 0) {
      if (starts.has(pos)) candidates.push(starts.get(pos));
      pos = joined.indexOf(target, pos + 1);
    }
  }
  return candidates;
}

/**
 * Bind a cue to an output frame. Accepts a number of seconds, or
 * {at}, {frame}, {line}, or {phrase} (exactly one).
 */
export function cueBinding(value, transcript, start, end, fps, label) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return frameOf(value, fps, label);
  }
  if (typeof value === 'string') value = { phrase: value };
  require(value && typeof value === 'object', `${label} cue needs at, frame, line or phrase`);
  const choices = ['at', 'frame', 'line', 'phrase'].filter((key) => key in value);
  require(choices.length === 1, `${label} cue needs exactly one of at, frame, line, phrase`);
  if ('frame' in value) {
    const frame = value.frame;
    require(Number.isInteger(frame), `${label}.frame must be integer`);
    return frame;
  }
  if ('at' in value) {
    return frameOf(value.at, fps, `${label}.at`);
  }
  return frameOf(phraseTime(value, transcript, start, end), fps, label);
}

/** Merge overlapping authored action spans; no editable hold exists inside one. */
export function motionWindows(source, sourceStart, sourceEnd, cueValues, srcFps) {
  const sceneId = source.id;
  const raw = source.motionWindows || [];
  require(Array.isArray(raw), `${sceneId}.motionWindows must be an array`);
  const knownCues = Object.fromEntries(cueValues.map((cue) => [cue.id, cue.sourceAt]));
  const spans = [];
  const ids = new Set();
  raw.forEach((item, i) => {
    require(item && typeof item === 'object', `${sceneId}.motionWindows[${i}] must be an object`);
    const windowId = item.id || `motion-${i + 1}`;
    require(typeof windowId === 'string' && windowId && !ids.has(windowId), `${sceneId} motion-window IDs must be unique`);
    ids.add(windowId);
    const start = number(item.start, `${sceneId}.${windowId}.start`);
    const end = number(item.end, `${sceneId}.${windowId}.end`);
    require(
      sourceStart <= start && start < end && end <= sourceEnd,
      `${sceneId}.${windowId} must lie inside its original scene`,
    );
    require(
      end - start >= 1 / srcFps - 1e-8,
      `${sceneId}.${windowId} must protect at least one original frame`,
    );
    const anchor = item.anchorCue;
    if (anchor != null) {
      require(anchor in knownCues, `${sceneId}.${windowId} unknown anchorCue ${anchor}`);
      require(
        start <= knownCues[anchor] && knownCues[anchor] <= end,
        `${sceneId}.${windowId} anchorCue ${anchor} falls outside its action window`,
      );
    }
    spans.push({ ids: [windowId], start, end, anchorCues: anchor ? [anchor] : [] });
  });
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const span of spans) {
    if (merged.length && span.start <= merged[merged.length - 1].end + 1e-8) {
      const previous = merged[merged.length - 1];
      previous.end = Math.max(previous.end, span.end);
      previous.ids.push(...span.ids);
      previous.anchorCues.push(...span.anchorCues);
    } else {
      merged.push({ ...span, ids: [...span.ids], anchorCues: [...span.anchorCues] });
    }
  }
  return merged;
}

export function uniqueKnots(points, sceneId) {
  const ordered = [...points].sort((a, b) => a.sourceAt - b.sourceAt || a.outputFrame - b.outputFrame);
  const result = [];
  for (const point of ordered) {
    const sourceAt = Math.round(point.sourceAt * 1e8) / 1e8;
    if (result.length && Math.abs(sourceAt - result[result.length - 1].sourceAt) < 1e-8) {
      require(
        point.outputFrame === result[result.length - 1].outputFrame,
        `${sceneId} has two target times for one source cue`,
      );
      continue;
    }
    if (result.length) {
      require(
        point.outputFrame > result[result.length - 1].outputFrame,
        `Protected action windows overlap in ${sceneId}; extend it or move target cue times`,
      );
    }
    result.push({ sourceAt, outputFrame: point.outputFrame });
  }
  return result;
}

export function sourceBounds(scene) {
  const start = scene.source?.start ?? scene.sourceStart;
  const end = scene.source?.end ?? scene.sourceEnd;
  return { start: number(start, `${scene.id}.source.start`), end: number(end, `${scene.id}.source.end`) };
}

/**
 * Compile one scene instance: bind cues, pin motion windows at 1x, and
 * return knots / time_map / a unit-page clock.
 *
 * @param {object} source  pack scene (id, source/sourceStart, cues, motionWindows, minFrames, maxHoldFrames)
 * @param {object} target  {cues: {id: binding}, id?}
 * @param {object} opts    {outputStart, outputEnd, fps, srcFps, transcript}
 */
export function timedScene(source, target, opts = {}) {
  const sceneId = source.id;
  const fps = integer(opts.fps ?? source.fps ?? 60, 'fps', { minimum: 1 });
  const srcFps = integer(opts.srcFps ?? source.fps ?? fps, 'srcFps', { minimum: 1 });
  const outputStart = integer(opts.outputStart ?? 0, 'outputStart');
  const outputEnd = integer(opts.outputEnd, 'outputEnd', { minimum: 1 });
  const transcript = opts.transcript || [];
  const bounds = sourceBounds(source);
  const srcStart = bounds.start;
  const srcEnd = bounds.end;
  require(0 <= srcStart && srcStart < srcEnd, `${sceneId}.source must have increasing nonnegative times`);
  const targetFrames = outputEnd - outputStart;
  const minFrames = integer(source.minFrames ?? 1, `${sceneId}.minFrames`, { minimum: 1 });
  require(
    targetFrames >= minFrames,
    `${sceneId} needs at least ${minFrames} frames, got ${targetFrames}; choose fewer beats or more narration`,
  );
  const maxHold = source.maxHoldFrames;
  if (maxHold != null) {
    const extra = targetFrames - frameOf(srcEnd - srcStart, fps, 'source length');
    require(
      extra <= integer(maxHold, `${sceneId}.maxHoldFrames`),
      `${sceneId} would add ${extra} hold frames (limit ${maxHold}); split narration into another scene`,
    );
  }
  const authoredCues = source.cues || [];
  require(Array.isArray(authoredCues), `${sceneId}.cues must be an array`);
  const supplied = target.cues || {};
  require(supplied && typeof supplied === 'object' && !Array.isArray(supplied), `Target ${sceneId}.cues must be an object`);
  const cueIds = new Set();
  for (const cue of authoredCues) {
    require(cue && typeof cue === 'object' && cue.id, `${sceneId} has invalid or repeated cue ids`);
    require(!cueIds.has(cue.id), `${sceneId} has invalid or repeated cue ids`);
    cueIds.add(cue.id);
  }
  const unknown = Object.keys(supplied).filter((id) => !cueIds.has(id)).sort();
  require(!unknown.length, `Unknown cues for ${sceneId}: ${unknown.join(', ')}`);

  let explicit = [[srcStart, outputStart], [srcEnd, outputEnd]];
  const cueValues = [];
  for (const cue of authoredCues) {
    const cueId = cue.id;
    const at = number(cue.at, `${sceneId}.${cueId}.at`);
    require(srcStart <= at && at <= srcEnd, `${sceneId}.${cueId} lies outside source scene`);
    const required = cue.required ?? (cue.kind === 'word' || cue.kind === 'semantic');
    let out = null;
    if (cueId in supplied) {
      out = cueBinding(supplied[cueId], transcript, outputStart / fps, outputEnd / fps, fps, `${sceneId}.${cueId}`);
      require(outputStart <= out && out <= outputEnd, `${sceneId}.${cueId} target is outside selected scene`);
      explicit.push([at, out]);
    } else {
      require(!required, `Bind semantic cue ${sceneId}.${cueId} to a new spoken word/line or explicit time`);
    }
    cueValues.push({
      id: cueId,
      sourceAt: at,
      outputFrame: out,
      kind: cue.kind || 'beat',
      explicit: out != null,
      lockBeforeFrames: cue.lockBeforeFrames ?? 0,
      lockAfterFrames: cue.lockAfterFrames ?? cue.lockFrames ?? 0,
    });
  }
  explicit.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const compactExplicit = [];
  for (const point of explicit) {
    if (compactExplicit.length && Math.abs(point[0] - compactExplicit[compactExplicit.length - 1][0]) < 1e-8) {
      require(
        point[1] === compactExplicit[compactExplicit.length - 1][1],
        `Cue order for ${sceneId} gives different target frames for one source time`,
      );
      continue;
    }
    compactExplicit.push(point);
  }
  explicit = compactExplicit;
  for (let i = 0; i < explicit.length - 1; i++) {
    const prev = explicit[i];
    const nxt = explicit[i + 1];
    require(
      nxt[0] > prev[0] && nxt[1] > prev[1],
      `Cue order for ${sceneId} conflicts with original choreography or leaves no output frames`,
    );
  }

  const windows = motionWindows(source, srcStart, srcEnd, cueValues, srcFps);
  let fixedPoints = explicit.map(([at, out]) => ({ sourceAt: at, outputFrame: out }));
  const placedWindows = [];
  for (const window of windows) {
    const start = window.start;
    const end = window.end;
    const inside = cueValues.filter((cue) => start - 1e-8 <= cue.sourceAt && cue.sourceAt <= end + 1e-8);
    const known = inside.filter((cue) => cue.explicit).map((cue) => [cue.sourceAt, cue.outputFrame]);
    if (Math.abs(start - srcStart) < 1e-8) known.push([srcStart, outputStart]);
    if (Math.abs(end - srcEnd) < 1e-8) known.push([srcEnd, outputEnd]);
    let anchorAt;
    let anchorOutput;
    if (known.length) {
      [anchorAt, anchorOutput] = known[0];
    } else {
      const preferred = inside.find((cue) => window.anchorCues.includes(cue.id));
      anchorAt = preferred ? preferred.sourceAt : start;
      anchorOutput = Math.floor(interpolate(anchorAt, explicit) + 0.5);
    }
    const shift = anchorOutput - frameOf(anchorAt, fps, 'motion anchor');
    const pinned = (at) => {
      const predicted = frameOf(at, fps, 'source action time') + shift;
      for (const [fixedAt, fixedFrame] of known) {
        if (Math.abs(at - fixedAt) < 1e-8) {
          require(
            Math.abs(predicted - fixedFrame) <= 1,
            `${sceneId} motion window ${window.ids.join(',')} cannot keep original action speed: `
              + `bound spoken cues are ${Math.abs(predicted - fixedFrame)} frames apart from the original choreography. `
              + 'Move the cue, lengthen the scene, or choose another macro scene',
          );
          return fixedFrame;
        }
      }
      return predicted;
    };
    const windowStart = pinned(start);
    const windowEnd = pinned(end);
    require(
      outputStart <= windowStart && windowStart < windowEnd && windowEnd <= outputEnd,
      `${sceneId} motion window ${window.ids.join(',')} does not fit in target scene; `
        + 'lengthen the scene or choose a shorter macro scene',
    );
    const originalFrames = frameOf(end - start, fps, 'motion length');
    require(
      Math.abs((windowEnd - windowStart) - originalFrames) <= 1,
      `${sceneId} motion window ${window.ids.join(',')} would change original action duration; `
        + 'lengthen the scene or move its spoken anchor',
    );
    fixedPoints.push({ sourceAt: start, outputFrame: windowStart }, { sourceAt: end, outputFrame: windowEnd });
    for (const cue of inside) {
      const out = pinned(cue.sourceAt);
      if (cue.explicit) {
        require(
          Math.abs(out - cue.outputFrame) <= 1,
          `${sceneId}.${cue.id} conflicts with motion window ${window.ids.join(',')}`,
        );
      } else {
        cue.outputFrame = out;
      }
      fixedPoints.push({ sourceAt: cue.sourceAt, outputFrame: cue.outputFrame });
    }
    placedWindows.push({
      ids: window.ids,
      sourceStart: start,
      sourceEnd: end,
      outputStartFrame: windowStart,
      outputEndFrame: windowEnd,
      speed: 'source-1x',
      anchorCues: window.anchorCues,
    });
  }

  fixedPoints = uniqueKnots(fixedPoints, sceneId);
  const fixedPairs = fixedPoints.map((p) => [p.sourceAt, p.outputFrame]);
  for (const cue of cueValues) {
    if (cue.outputFrame == null) {
      cue.outputFrame = Math.floor(interpolate(cue.sourceAt, fixedPairs) + 0.5);
    }
  }
  cueValues.sort((a, b) => a.sourceAt - b.sourceAt);
  for (let i = 0; i < cueValues.length - 1; i++) {
    const a = cueValues[i];
    const b = cueValues[i + 1];
    require(
      a.sourceAt < b.sourceAt && a.outputFrame < b.outputFrame,
      `${sceneId} cannot fit all authored beats in target duration; extend this scene or omit a source beat`,
    );
  }

  let anchors = [{ sourceAt: srcStart, outputFrame: outputStart }];
  anchors.push(...cueValues.map((c) => ({ sourceAt: c.sourceAt, outputFrame: c.outputFrame })));
  anchors.push({ sourceAt: srcEnd, outputFrame: outputEnd });
  anchors = uniqueKnots(anchors, sceneId);
  const protectedPts = [...anchors, ...fixedPoints];
  for (const cue of cueValues) {
    if (placedWindows.some((window) => window.sourceStart - 1e-8 <= cue.sourceAt && cue.sourceAt <= window.sourceEnd + 1e-8)) {
      continue;
    }
    for (const [direction, field] of [[-1, 'lockBeforeFrames'], [1, 'lockAfterFrames']]) {
      const lock = integer(cue[field], `${sceneId}.${cue.id}.${field}`);
      if (lock) {
        const srcAt = cue.sourceAt + direction * lock / srcFps;
        const outAt = cue.outputFrame + direction * Math.round(lock * fps / srcFps);
        require(
          srcStart <= srcAt && srcAt <= srcEnd && outputStart <= outAt && outAt <= outputEnd,
          `Protected motion window around ${sceneId}.${cue.id} exceeds scene boundary`,
        );
        protectedPts.push({ sourceAt: srcAt, outputFrame: outAt });
      }
    }
  }
  for (const [direction, name] of [[1, 'entryLockFrames'], [-1, 'exitLockFrames']]) {
    const lock = integer(source[name] ?? 0, `${sceneId}.${name}`);
    if (lock) {
      const srcAt = (direction === 1 ? srcStart : srcEnd) + direction * lock / srcFps;
      const outAt = (direction === 1 ? outputStart : outputEnd) + direction * Math.round(lock * fps / srcFps);
      protectedPts.push({ sourceAt: srcAt, outputFrame: outAt });
    }
  }
  const knots = uniqueKnots(protectedPts, sceneId);
  const intervals = [];
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    const srcSeconds = b.sourceAt - a.sourceAt;
    const outputSeconds = (b.outputFrame - a.outputFrame) / fps;
    intervals.push({
      sourceStart: a.sourceAt,
      sourceEnd: b.sourceAt,
      startFrame: a.outputFrame,
      endFrame: b.outputFrame,
      sourceSecondsPerOutputSecond: Number((srcSeconds / outputSeconds).toFixed(8)),
    });
  }

  const timeMap = knots.map((knot) => ({ source: knot.sourceAt, output_frame: knot.outputFrame }));
  const duration = (outputEnd - outputStart) / fps;
  return {
    id: target.id || sceneId,
    sceneId,
    sourceStart: srcStart,
    sourceEnd: srcEnd,
    startFrame: outputStart,
    endFrame: outputEnd,
    outputStart: Number((outputStart / fps).toFixed(6)),
    outputEnd: Number((outputEnd / fps).toFixed(6)),
    anchors,
    knots,
    intervals,
    motionWindows: placedWindows,
    fidelity: placedWindows.length ? 'motion-windows' : 'cue-only',
    cues: cueValues,
    voiceClock: 'output',
    sceneClock: 'source-via-knots',
    time_map: timeMap,
    clock: clockFromKnots(knots, duration, srcStart, srcEnd, fps, placedWindows, cueValues),
  };
}

/** Convert knots into the segment clock unit-page.mjs / outputTimeAt already consume. */
export function clockFromKnots(knots, outDuration, sourceStart, sourceEnd, fps = 60, placedWindows = [], cueValues = []) {
  const segs = [];
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i];
    const b = knots[i + 1];
    const out0 = (a.outputFrame) / fps;
    const out1 = (b.outputFrame) / fps;
    const src0 = a.sourceAt;
    const src1 = b.sourceAt;
    const hold = Math.abs(src1 - src0) < 1e-8;
    const midSrc = (src0 + src1) / 2;
    const inAction = placedWindows.some((w) => w.sourceStart - 1e-8 <= midSrc && midSrc <= w.sourceEnd + 1e-8);
    segs.push({
      type: hold ? 'hold' : inAction ? 'action' : 'gap',
      out0,
      out1,
      src0,
      src1,
      hold,
    });
  }
  return {
    duration: Number(Number(outDuration).toFixed(4)),
    sourceStart,
    sourceEnd,
    segments: segs,
    knots,
    time_map: knots.map((k) => ({ source: k.sourceAt, output_frame: k.outputFrame })),
    motionWindows: placedWindows,
    cues: cueValues,
    fidelity: placedWindows.length ? 'motion-windows' : 'cue-only',
  };
}

/**
 * Build a one-row transcript (with word timings) from a word list, shifting
 * times so 0 is the scene's local output start (`clipAt`).
 */
export function transcriptFromWords(words, clipAt = 0, end = Infinity) {
  const list = Array.isArray(words) ? words : [];
  const shifted = list
    .map((w) => ({
      text: String(w.text ?? ''),
      start: Number(w.start) - Number(clipAt || 0),
      end: Number(w.end) - Number(clipAt || 0),
    }))
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > 0 && w.start < end);
  if (!shifted.length) return [];
  const start = Math.max(0, shifted[0].start);
  const stop = shifted[shifted.length - 1].end;
  return [{
    id: '1',
    start,
    end: stop,
    text: shifted.map((w) => w.text).join(''),
    words: shifted,
  }];
}
