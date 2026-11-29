/**
 * Bind pack semantic cues to this talk's word timings, then compile a
 * 1x-motion-window knot clock via timedScene.
 *
 * Phrase paths follow classic-performance@1.0.0 slot inputPath roles
 * (container.heading, proof.heading, …). A required cue that cannot be
 * placed without stretching a motion window is a skip, not a guess.
 */
import {
  AdaptError,
  frameOf,
  listPhraseTimes,
  tidy,
  timedScene,
  transcriptFromWords,
} from './timed-scene.mjs';

/** Semantic input paths whose copy is expected to appear in the talk. */
export const CUE_PHRASE_PATHS = {
  'claim-into-container': {
    container: ['container.heading', 'container.name', 'claim.context'],
    proof: ['proof.heading'],
    response: ['response.resolve', 'response.setup', 'response.impact'],
  },
  'evidence-focus': {
    overview: ['entry', 'claim', 'evidence.title'],
    result: ['evidence.resultTitle', 'conclusion'],
    focus: ['observations.0.before', 'observations.0.after', 'claim'],
  },
  'decompose-and-consolidate': {
    concept: ['concept', 'explanation', 'question'],
    decompose: ['decomposeHeading', 'parts.0.label', 'parts.0.sample'],
    result: ['result.conclusion', 'result.file', 'consolidateHeading'],
  },
};

export function isRequiredCue(cue) {
  if (!cue) return false;
  if (cue.required != null) return Boolean(cue.required);
  return cue.kind === 'word' || cue.kind === 'semantic';
}

export function requiredCues(scene) {
  return (scene?.cues || []).filter(isRequiredCue);
}

function pathGet(obj, path) {
  if (!path) return '';
  return path.split('.').reduce((cur, key) => (cur == null ? undefined : cur[key]), obj);
}

function addPhrase(list, seen, text) {
  const raw = String(text ?? '').trim();
  if (!raw) return;
  const key = tidy(raw);
  if (!key || seen.has(key)) return;
  seen.add(key);
  list.push(raw);
}

function joinLocal(words) {
  return (words || []).map((w) => String(w.text ?? '')).join('');
}

/** Spoken sentences of this beat, on the local (clip-relative) clock. */
export function localSentences(words, clipAt = 0) {
  const list = Array.isArray(words) ? words : [];
  const groups = [];
  let cur = [];
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    if (!w || w.text == null) continue;
    cur.push(w);
    const next = list[i + 1];
    const hard = /[。！？!?；;]$/.test(String(w.text));
    const pause = next ? next.start - w.end >= 0.45 : true;
    if (cur.length && (hard || pause)) {
      groups.push(cur);
      cur = [];
    }
  }
  if (cur.length) groups.push(cur);
  return groups.map((group) => ({
    text: joinLocal(group),
    start: Number(group[0].start) - Number(clipAt || 0),
    end: Number(group[group.length - 1].end) - Number(clipAt || 0),
  })).filter((s) => s.end > 0 && tidy(s.text));
}

export function phraseCandidates(scene, cue, opts = {}) {
  const { values, inputs, words, at } = opts;
  const paths = CUE_PHRASE_PATHS[scene.id]?.[cue.id] || [];
  const seen = new Set();
  const phrases = [];
  for (const path of paths) {
    addPhrase(phrases, seen, pathGet(inputs, path));
  }
  for (const slot of scene.slots || []) {
    if (paths.includes(slot.inputPath)) addPhrase(phrases, seen, values?.[slot.id]);
  }
  for (const sentence of localSentences(words, at)) {
    addPhrase(phrases, seen, sentence.text);
  }
  return phrases;
}

function timesForPhrase(phrase, transcript, start, end) {
  try {
    return listPhraseTimes({ phrase }, transcript, start, end).filter((t) => t >= start - 1e-6 && t <= end + 1e-6);
  } catch (err) {
    if (err instanceof AdaptError) return [];
    throw err;
  }
}

/**
 * Try to bind every required cue and compile timedScene.
 * @returns {{ ok: true, planned: object, clock: object, bindings: object } | { ok: false, reason: string, missing?: string }}
 */
export function bindAndTimeScene(scene, opts = {}) {
  const fps = scene.fps || 60;
  const at = Number(opts.at || 0);
  const outDur = Number(opts.outDur);
  const words = opts.words || [];
  const values = opts.values || {};
  const inputs = opts.inputs || {};
  const required = requiredCues(scene);

  if (!required.length) {
    return { ok: true, clock: null, planned: null, bindings: {}, fallback: 'mapUnitClock' };
  }

  if (!Number.isFinite(outDur) || outDur <= 0) {
    return { ok: false, reason: `${scene.id}: missing output duration` };
  }

  const outputStart = 0;
  const outputEnd = frameOf(outDur, fps, `${scene.id}.outputEnd`);
  const transcript = transcriptFromWords(words, at, outDur);
  if (!transcript.length) {
    return { ok: false, reason: `${scene.id}: no word timings to bind cues`, missing: required[0].id };
  }

  const collectTimes = (cue) => {
    const times = [];
    const seen = new Set();
    const push = (localAt, phrase) => {
      const key = localAt.toFixed(4);
      if (seen.has(key)) return;
      if (localAt < -1e-6 || localAt > outDur + 1e-6) return;
      seen.add(key);
      times.push({ at: Number(localAt), phrase });
    };
    for (const phrase of phraseCandidates(scene, cue, { values, inputs, words, at })) {
      for (const t of timesForPhrase(phrase, transcript, 0, outDur)) push(t, phrase);
    }
    for (const sentence of localSentences(words, at)) {
      push(sentence.start, sentence.text);
    }
    // Mid-sentence word starts: sentence boundaries often miss the
    // narrow feasible band left by leading 1x windows.
    for (const word of words || []) {
      const text = String(word.text ?? '');
      if (!tidy(text)) continue;
      push(Number(word.start) - Number(at || 0), text);
    }
    times.sort((a, b) => a.at - b.at);
    return times;
  };

  const trailingAction = (afterSrc) => {
    let n = 0;
    for (const w of scene.motionWindows || []) {
      if (w.end <= afterSrc + 1e-8) continue;
      n += Math.max(0, w.end - Math.max(w.start, afterSrc));
    }
    return n;
  };
  const prefixAction = (beforeSrc) => {
    let n = 0;
    for (const w of scene.motionWindows || []) {
      if (w.start >= beforeSrc - 1e-8) continue;
      n += Math.max(0, Math.min(w.end, beforeSrc) - w.start);
    }
    return n;
  };

  // Cues that share a motion window must keep their source spacing (1x).
  // Bind one spoken anchor per window and derive the others from pack deltas.
  const merged = [];
  for (const w of [...(scene.motionWindows || [])].sort((a, b) => a.start - b.start)) {
    if (merged.length && w.start <= merged[merged.length - 1].end + 1e-8) {
      const prev = merged[merged.length - 1];
      prev.end = Math.max(prev.end, w.end);
      prev.ids.push(w.id);
    } else {
      merged.push({ start: w.start, end: w.end, ids: [w.id] });
    }
  }
  const grouped = new Map();
  for (const cue of required) {
    const win = merged.find((w) => w.start - 1e-8 <= cue.at && cue.at <= w.end + 1e-8);
    const key = win ? `w:${win.ids.join('+')}` : `free:${cue.id}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(cue);
  }

  const groups = [];
  for (const cues of grouped.values()) {
    const sets = [];
    const seenSet = new Set();
    for (const anchor of cues) {
      for (const spoken of collectTimes(anchor)) {
        const supplied = {};
        const bindings = {};
        let ok = true;
        for (const cue of cues) {
          const localAt = spoken.at + (cue.at - anchor.at);
          if (localAt < -1e-6 || localAt > outDur + 1e-6) {
            ok = false;
            break;
          }
          supplied[cue.id] = { at: localAt };
          bindings[cue.id] = {
            at: localAt,
            phrase: cue.id === anchor.id ? spoken.phrase : undefined,
            derivedFrom: anchor.id,
          };
        }
        if (!ok) continue;
        const stamp = cues.map((c) => `${c.id}:${supplied[c.id].at.toFixed(4)}`).join('|');
        if (seenSet.has(stamp)) continue;
        seenSet.add(stamp);
        sets.push({ supplied, bindings });
      }
    }
    const lead = cues[0];
    const earliest = prefixAction(lead.at);
    const latest = outDur - trailingAction(lead.at);
    sets.sort((a, b) => {
      const ta = a.supplied[lead.id].at;
      const tb = b.supplied[lead.id].at;
      const sa = ta >= earliest - 1e-6 && ta <= latest + 1e-6 ? 0 : 1;
      const sb = tb >= earliest - 1e-6 && tb <= latest + 1e-6 ? 0 : 1;
      return sa - sb || ta - tb;
    });
    const limited = sets.filter((s, i) => {
      const ta = s.supplied[lead.id].at;
      return (ta >= earliest - 1e-6 && ta <= latest + 1e-6) || i < 6;
    }).slice(0, 16);
    groups.push({ cues, sets: limited.length ? limited : sets.slice(0, 16) });
  }

  const missing = groups.find((g) => !g.sets.length);
  if (missing) {
    return {
      ok: false,
      reason: `Bind semantic cue ${scene.id}.${missing.cues[0].id} to a new spoken word/line or explicit time`,
      missing: missing.cues[0].id,
    };
  }

  let lastError = null;
  const search = (index, supplied, bindings) => {
    if (index === groups.length) {
      try {
        const planned = timedScene(scene, { id: opts.instanceId || scene.id, cues: supplied }, {
          outputStart,
          outputEnd,
          fps,
          srcFps: fps,
          transcript,
        });
        planned._bindings = bindings;
        return planned;
      } catch (err) {
        if (err instanceof AdaptError) {
          lastError = err.message;
          return null;
        }
        throw err;
      }
    }
    for (const option of groups[index].sets) {
      const planned = search(
        index + 1,
        { ...supplied, ...option.supplied },
        { ...bindings, ...option.bindings },
      );
      if (planned) return planned;
    }
    return null;
  };

  const planned = search(0, {}, {});
  if (!planned) {
    return {
      ok: false,
      reason: lastError || `${scene.id} required cues do not fit in ${outDur.toFixed(2)}s at source 1x`,
    };
  }
  return { ok: true, planned, clock: planned.clock, bindings: planned._bindings || {} };
}

/** True when every placed motion window stays within 1 frame of source duration. */
export function motionWindowsAre1x(clock, fps = 60) {
  const windows = clock?.motionWindows || [];
  if (!windows.length) return false;
  return windows.every((w) => {
    const src = w.sourceEnd - w.sourceStart;
    const out = (w.outputEndFrame - w.outputStartFrame) / fps;
    return Math.abs(out - src) <= 1 / fps + 1e-9;
  });
}
