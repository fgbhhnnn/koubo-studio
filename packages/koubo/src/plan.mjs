/**
 * Rule-based talking-head cut planner.
 *
 * Keep short natural pauses. Cut fillers (嗯/啊/um…), multi-token
 * stutters, hesitation phrases (including character-split Scribe
 * tokens), false starts / repeated takes, and trim dead silence:
 * mid-sentence hesitation gaps more tightly than sentence-end pauses.
 * Optional audio silences shrink Scribe word spans that swallowed a
 * breath. Messy recordings are flagged for review, but clear repeats
 * and fillers are still cut.
 */

export const DEFAULT_PLAN_OPTIONS = Object.freeze({
  naturalPauseMin: 0.3,
  naturalPauseMax: 0.5,
  /** Sentence-end (after 。！？): trim gaps longer than this. */
  longSilence: 0.50,
  keepSilence: 0.24,
  /** Mid-sentence hesitation (no 。！？ before the gap). */
  midLongSilence: 0.38,
  midKeepSilence: 0.14,
  /** Clamp a 1-character CJK Scribe token that swallowed a breath. */
  maxCharWordDuration: 0.48,
  clampedCharWordDuration: 0.32,
  fillerMaxDuration: 0.7,
  falseStartMaxWords: 4,
  falseStartMaxChars: 12,
  falseStartGap: 4,
  sentenceRepeatSimilarity: 0.75,
  sentenceRepeatGap: 5,
  lookAheadSentences: 3,
  repeatNgramMax: 6,
  repeatNgramGap: 0.8,
  /** Max content chars in the abandoned first clause for a same-prefix rephrase. */
  clauseRestartMaxChars: 8,
  /** Split clauses on a brief pause, tighter than sentence grouping. */
  clausePauseGap: 0.18,
  messyDeleteWordRatio: 0.35,
  messyFlagMinDeletes: 6,
});

const CORE_FILLERS = new Set([
  '嗯', '嗯嗯', '嗯啊', '啊', '呃', '额', '唔', '喔', '哎', '唉',
  '哼', '哈', '呵',
  'um', 'uh', 'uhh', 'erm', 'hmm', 'ah', 'er', 'uh-huh', 'mm', 'mmm',
]);

const HESITATION_PHRASES = [
  '然后那个', '什么来着', '就是说', '怎么说', '那个', '就是',
  'you know', 'i mean', 'like',
];

const RETAKE_CUES = new Set([
  '不对', '错了', '重来', '再来', '再来一遍', '再说一遍', '重新来',
  '算了', '不是', '等一下', '等下', '停一下', '停',
  'wait', 'sorry', 'restart', 'redo', 'again',
]);

const PUNCT_RE = /[。！？!?；;，,、…]+$/;
const SENTENCE_END_RE = /[。！？!?]+\s*$/;

/**
 * @param {unknown} raw
 * @returns {{ text: string, start: number, end: number, type: string, speaker_id?: string }[]}
 */
export function normalizeWords(raw) {
  const list = Array.isArray(raw) ? raw : raw?.words;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const type = item.type || 'word';
    if (type === 'spacing' || type === 'audio_event') continue;
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    const start = Number(item.start);
    let end = Number(item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    if (end === start) end = start + 0.02; // some STT tokens are instantaneous
    out.push({
      text,
      start,
      end,
      type,
      ...(item.speaker_id ? { speaker_id: item.speaker_id } : {}),
    });
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

function normalizeToken(text) {
  return String(text).trim().toLowerCase().replace(PUNCT_RE, '').replace(/\s+/g, '');
}

function charCount(text) {
  return normalizeToken(text).length;
}

function isCoreFiller(word, options) {
  const token = normalizeToken(word.text);
  if (!CORE_FILLERS.has(token)) return false;
  const dur = word.end - word.start;
  if (dur > options.fillerMaxDuration) return false;
  // Keep a trailing exclamation 啊/哦 that is glued to the previous word
  // (gap < 0.12s) and longer than a hesitation grunt.
  if ((token === '啊' || token === '哦' || token === '喔') && dur >= 0.28) {
    return false;
  }
  return true;
}

function hesitationSpanAt(words, i, options) {
  const maxLen = Math.max(...HESITATION_PHRASES.map((p) => p.replace(/\s+/g, '').length));
  const phrases = HESITATION_PHRASES.map((p) => p.replace(/\s+/g, '')).sort((a, b) => b.length - a.length);
  let acc = '';
  let end = i - 1;
  for (let j = i; j < words.length && acc.length < maxLen; j++) {
    const piece = normalizeToken(words[j].text);
    if (!piece) break;
    acc += piece;
    end = j;
    if (phrases.includes(acc)) {
      const spanStart = words[i].start;
      const spanEnd = words[end].end;
      const dur = spanEnd - spanStart;
      const prev = words[i - 1];
      const next = words[end + 1];
      const gapBefore = prev ? spanStart - prev.end : Infinity;
      const gapAfter = next ? next.start - spanEnd : Infinity;
      // Being at the start/end of the file is not itself a stall if the
      // phrase is glued to neighbouring content (e.g. 「就是今天」).
      const stalled = (gapBefore >= 0.22 && (gapAfter >= 0.18 || !next))
        || (gapAfter >= 0.22 && (gapBefore >= 0.18 || !prev));
      if (dur <= options.fillerMaxDuration && stalled) {
        return { startIdx: i, endIdx: end, text: acc, start: spanStart, end: spanEnd };
      }
      return null;
    }
  }
  return null;
}

/**
 * @param {string} a
 * @param {string} b
 */
export function similarity(a, b) {
  const s = normalizeToken(a);
  const t = normalizeToken(b);
  if (!s && !t) return 1;
  if (!s || !t) return 0;
  if (s === t) return 1;
  if (s.includes(t) || t.includes(s)) {
    return Math.min(s.length, t.length) / Math.max(s.length, t.length);
  }
  const dist = levenshtein(s, t);
  return 1 - dist / Math.max(s.length, t.length);
}

/** True when two lines are the same take, or the later one is a slightly rephrased restart. */
export function retakeSimilar(a, b, threshold = DEFAULT_PLAN_OPTIONS.sentenceRepeatSimilarity) {
  const s = normalizeToken(a);
  const t = normalizeToken(b);
  const n = Math.min(s.length, t.length);
  // Short lines like 「这是第一句」vs「这是第二句」only differ by one character
  // and must not be treated as the same take.
  const needed = n < 8 ? Math.max(threshold, 0.9) : threshold;
  const sim = similarity(a, b);
  if (sim >= needed) return true;
  if (n < 6) return false;
  let k = 0;
  while (k < n && s[k] === t[k]) k += 1;
  return k >= 6 && k / n >= 0.7;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const row = new Array(n + 1);
  for (let j = 0; j <= n; j++) row[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = row[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return row[n];
}

/**
 * Split words into sentence-like groups: punctuation, or a pause longer than
 * naturalPauseMax (but 0.3–0.5s is still the same group).
 */
export function groupSentences(words, options = DEFAULT_PLAN_OPTIONS) {
  const groups = [];
  let current = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    current.push(w);
    const next = words[i + 1];
    const punct = PUNCT_RE.test(w.text);
    const longPause = next ? (next.start - w.end) > options.naturalPauseMax + 1e-9 : true;
    if (punct || longPause) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

function sentenceText(group) {
  return group.map((w) => w.text).join('');
}

function isRetakeCue(group) {
  const t = normalizeToken(sentenceText(group));
  if (!t) return false;
  if (RETAKE_CUES.has(t)) return true;
  for (const cue of RETAKE_CUES) {
    if (t === cue) return true;
    if (t.startsWith(cue) && t.length <= cue.length + 2) return true;
  }
  return false;
}

/**
 * Merge overlapping / touching intervals.
 * @param {{start:number,end:number}[]} ranges
 */
export function mergeRanges(ranges) {
  const list = ranges
    .filter((r) => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out = [];
  for (const r of list) {
    const last = out[out.length - 1];
    if (!last || r.start > last.end + 1e-4) out.push({ ...r });
    else {
      last.end = Math.max(last.end, r.end);
      if (r.reason && last.reason && r.reason !== last.reason) {
        last.reason = `${last.reason}+${r.reason}`;
      }
      if (r.text) last.text = `${last.text || ''} ${r.text}`.trim();
    }
  }
  return out;
}

/**
 * Invert delete ranges against [0, duration] into keep ranges.
 */
export function keepRangesFromDeletes(deletes, duration) {
  const cuts = mergeRanges(deletes.map((d) => ({ start: d.start, end: d.end })));
  const keeps = [];
  let cursor = 0;
  for (const c of cuts) {
    const start = Math.max(0, c.start);
    const end = Math.min(duration, c.end);
    if (start > cursor + 1e-4) keeps.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  if (duration > cursor + 1e-4) keeps.push({ start: cursor, end: duration });
  return keeps;
}

/**
 * Map a source time onto the clean timeline defined by keep ranges.
 * Times inside a deleted region clamp to the start of the following keep
 * (or the end of the clean timeline).
 */
export function mapSourceTimeToClean(keeps, t) {
  let acc = 0;
  for (const k of keeps) {
    if (t < k.start) return acc;
    if (t <= k.end) return acc + (t - k.start);
    acc += k.end - k.start;
  }
  return acc;
}

export function mapWordsToClean(words, keeps) {
  return words
    .filter((w) => keeps.some((k) => w.end > k.start + 1e-4 && w.start < k.end - 1e-4))
    .map((w) => {
      const start = mapSourceTimeToClean(keeps, Math.max(w.start, firstOverlapping(keeps, w).start));
      const end = mapSourceTimeToClean(keeps, Math.min(w.end, firstOverlapping(keeps, w).end));
      return { ...w, sourceStart: w.start, sourceEnd: w.end, start, end };
    })
    .map((w) => w.end > w.start ? w : { ...w, end: w.start + 0.02 });
}

function firstOverlapping(keeps, w) {
  return keeps.find((k) => w.end > k.start && w.start < k.end) || keeps[0] || { start: w.start, end: w.end };
}

function coveredBy(deletes, w) {
  return deletes.some((d) => w.start >= d.start - 1e-4 && w.end <= d.end + 1e-4);
}

export function isSilenceDelete(d) {
  const reason = String(d?.reason || d?.kind || '');
  return reason.includes('long-silence') || d?.kind === 'silence';
}


export function isSentenceEndToken(text) {
  return SENTENCE_END_RE.test(String(text || ''));
}

/** Comma / enumeration / semicolon tokens that should be deleted with a clause restart. */
export function isClausePunctToken(text) {
  return /^[，,、；;]+$/.test(String(text || '').trim());
}

const CONTRAST_LEFT_RE = /^(不是说|并不是|不是|并非|虽然|尽管|固然|不但|不仅|不只|一方面|第一|第二|第三|首先|其次|再次|另外|此外|要么)/;
const CONTRAST_RIGHT_RE = /^(而是|但不是|但是|可是|然而|而且|并且|况且|甚至|特别是|尤其是|另一方面|第二|第三|其次|再次|最后|还是|或者|否则|不然|反之|相反|同时|但)/;

function isContrastOrListPair(sa, sb) {
  return CONTRAST_LEFT_RE.test(sa) || CONTRAST_RIGHT_RE.test(sb);
}

function leadingPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let k = 0;
  while (k < n && a[k] === b[k]) k += 1;
  return k;
}

function contentWords(group) {
  return (group || []).filter((w) => normalizeToken(w.text));
}

function takeLastContentChars(group, n) {
  const content = contentWords(group);
  const out = [];
  let acc = 0;
  for (let i = content.length - 1; i >= 0 && acc < n; i--) {
    const c = charCount(content[i].text);
    if (out.length && acc + c > n) break;
    out.unshift(content[i]);
    acc += c;
  }
  return out;
}

function takeFirstContentChars(group, n) {
  const content = contentWords(group);
  const out = [];
  let acc = 0;
  for (let i = 0; i < content.length && acc < n; i++) {
    const c = charCount(content[i].text);
    if (out.length && acc + c > n) break;
    out.push(content[i]);
    acc += c;
  }
  return out;
}

function endWithTrailingClausePunct(group, lastContent) {
  if (!lastContent) return group?.length ? group[group.length - 1].end : 0;
  const idx = group.indexOf(lastContent);
  let end = lastContent.end;
  if (idx < 0) return end;
  for (let i = idx + 1; i < group.length; i++) {
    if (isClausePunctToken(group[i].text)) end = Math.max(end, group[i].end);
    else break;
  }
  // Also swallow trailing punct glued onto the last content token (「了，」).
  return end;
}

/**
 * Best oral-slip / phonetic self-correction across a clause boundary:
 * last 2–4 content chars of A ≈ first 2–4 of B, first char matches, B continues.
 */
const PARALLEL_TAIL_RE = /^(也|还|又|或|还是|或者|以及|并且|同时|都可|都行|都能|都可以)/;

function bestOralSlip(groupA, groupB) {
  const aAll = normalizeToken(sentenceText(groupA));
  const bAll = normalizeToken(sentenceText(groupB));
  let best = null;
  for (const L of [4, 3, 2]) {
    const tail = takeLastContentChars(groupA, L);
    const head = takeFirstContentChars(groupB, L);
    if (!tail.length || !head.length) continue;
    const sa = normalizeToken(sentenceText(tail));
    const sb = normalizeToken(sentenceText(head));
    if (sa.length < 2 || sb.length < 2) continue;
    if (sa === sb) continue;
    if (Math.abs(sa.length - sb.length) > 1) continue;
    const dist = levenshtein(sa, sb);
    const sim = 1 - dist / Math.max(sa.length, sb.length);
    if (sa[0] !== sb[0]) continue;
    const ok = (sa.length >= 3 && dist <= 2 && sim >= 0.5)
      || (sa.length === 2 && dist === 1);
    if (!ok) continue;
    if (bAll.length < sb.length + 2) continue;
    const remainder = bAll.slice(sb.length);
    if (PARALLEL_TAIL_RE.test(remainder)) continue;
    // Isolated same-frame pairs like 「按月买，按年买都可以」 look like slips.
    // Require leftover context before the mistaken word, or a clearly
    // longer completion after the correction (and no listing tail).
    const leftover = aAll.length - sa.length;
    if (leftover < 1 && bAll.length < sb.length + 4) continue;
    if (!best || sim > best.sim || (sim === best.sim && sa.length > best.sa.length)) {
      best = { tail, head, sa, sb, sim };
    }
  }
  return best;
}

/**
 * Hesitation mid-phrase (e.g. 按月 [0.4s] 定 [0.4s]，) can over-split a
 * short abandoned clause. Glue punct-only groups to the previous one, and
 * merge a short unpunctuated fragment into the preceding unfinished group.
 */
export function coalesceClauseGroups(groups) {
  const out = [];
  for (const g of groups || []) {
    if (!g?.length) continue;
    const last = out[out.length - 1];
    const onlyPunct = contentWords(g).length === 0;
    if (last && onlyPunct) {
      last.push(...g);
      continue;
    }
    if (last && !groupEndsClause(last) && charCount(sentenceText(last)) + charCount(sentenceText(g)) <= 8) {
      last.push(...g);
      continue;
    }
    out.push(g.slice());
  }
  return out;
}

function groupEndsClause(group) {
  if (!group?.length) return false;
  const last = group[group.length - 1];
  if (isSentenceEndToken(last.text) || isClausePunctToken(last.text) || PUNCT_RE.test(last.text)) return true;
  const content = contentWords(group);
  return Boolean(content.length && (isSentenceEndToken(content.at(-1).text) || PUNCT_RE.test(content.at(-1).text)));
}

/**
 * Adjacent comma / short-pause clause restarts the sentence grouper misses:
 * same-prefix incomplete rephrase (按月定，按月去收订阅费) and oral slips
 * that only restart the mistaken word (…就下降了，下架了一万四千部).
 */
export function collectClauseRestarts(sentences, existingDeletes = [], options = DEFAULT_PLAN_OPTIONS) {
  const out = [];
  const gapLim = options.falseStartGap ?? 4;
  const maxChars = options.clauseRestartMaxChars ?? 8;
  const clauses = coalesceClauseGroups(sentences);
  for (let i = 0; i < clauses.length - 1; i++) {
    const a = clauses[i];
    const b = clauses[i + 1];
    if (!a?.length || !b?.length) continue;
    if (a.some((w) => normalizeToken(w.text) && coveredBy(existingDeletes, w))) continue;
    if (b.some((w) => normalizeToken(w.text) && coveredBy(existingDeletes, w))) continue;
    const last = a[a.length - 1];
    if (isSentenceEndToken(last.text) || (contentWords(a).length && isSentenceEndToken(contentWords(a).at(-1).text))) {
      continue;
    }
    const sa = normalizeToken(sentenceText(a));
    const sb = normalizeToken(sentenceText(b));
    if (!sa || !sb || isContrastOrListPair(sa, sb)) continue;
    const gap = b[0].start - last.end;
    if (gap > gapLim + 1e-9) continue;

    const prefixLen = leadingPrefixLen(sa, sb);
    const firstRem = sa.slice(prefixLen);
    const secondRem = sb.slice(prefixLen);
    if (
      prefixLen >= 2
      && sa.length >= 2
      && sa.length <= maxChars
      && sb.length - sa.length >= 2
      && firstRem
      && !secondRem.startsWith(firstRem)
      && !secondRem.endsWith(firstRem)
    ) {
      const lastContent = contentWords(a).at(-1) || last;
      out.push({
        start: a[0].start,
        end: endWithTrailingClausePunct(a, lastContent),
        reason: 'false-start',
        kind: 'false-start',
        text: sentenceText(a),
      });
      continue;
    }

    const slip = bestOralSlip(a, b);
    if (slip) {
      const lastContent = slip.tail[slip.tail.length - 1];
      out.push({
        start: slip.tail[0].start,
        end: endWithTrailingClausePunct(a, lastContent),
        reason: 'oral-slip',
        kind: 'false-start',
        text: slip.sa,
      });
    }
  }
  return out;
}


/**
 * Shrink word start/end when an audio-detected silence overlaps a leading
 * or trailing edge, so a Scribe span that swallowed a breath becomes a
 * real gap that trimLongSilences can cut. Interior holes become silence
 * deletes (returned as `.interior`).
 *
 * @param {{start:number,end:number,text?:string}[]} words
 * @param {{start:number,end:number}[]} silences
 */
export function shrinkWordsBySilences(words, silences, { minKeep = 0.06 } = {}) {
  const next = (words || []).map((w) => ({ ...w }));
  const interior = [];
  if (!silences?.length) return { words: next, interior };
  for (const w of next) {
    const span = w.end - w.start;
    if (!(span > 0)) continue;
    for (const s of silences) {
      const overlapStart = Math.max(w.start, s.start);
      const overlapEnd = Math.min(w.end, s.end);
      if (overlapEnd - overlapStart <= 0.02) continue;
      const coversLead = s.start <= w.start + 0.03 && s.end < w.end - minKeep;
      const coversTrail = s.end >= w.end - 0.03 && s.start > w.start + minKeep;
      if (coversLead) {
        w.start = Math.min(w.end - minKeep, Math.max(w.start, s.end));
      } else if (coversTrail) {
        w.end = Math.max(w.start + minKeep, Math.min(w.end, s.start));
      } else if (s.start > w.start + 0.02 && s.end < w.end - 0.02) {
        const keep = 0.12;
        const cutStart = s.start + keep;
        if (cutStart < s.end - 1e-4) {
          interior.push({
            start: cutStart,
            end: s.end,
            reason: 'long-silence',
            kind: 'silence',
            text: '',
          });
        }
      }
    }
    if (w.end <= w.start) w.end = w.start + minKeep;
  }
  return { words: next, interior };
}

/**
 * ElevenLabs Scribe often stretches a single CJK character across a
 * preceding breath (e.g. 0.6s for 「么」). Clamp those tokens by
 * keeping the later part of the span, unless audio silences already
 * tightened them.
 */
export function clampStretchedCjkWords(words, options = DEFAULT_PLAN_OPTIONS) {
  const maxDur = Number(options.maxCharWordDuration ?? DEFAULT_PLAN_OPTIONS.maxCharWordDuration);
  const keepDur = Number(options.clampedCharWordDuration ?? DEFAULT_PLAN_OPTIONS.clampedCharWordDuration);
  return (words || []).map((w) => {
    const text = String(w.text || '');
    const dur = w.end - w.start;
    if (text.length !== 1 || !/[\u3400-\u9fff]/.test(text) || dur <= maxDur + 1e-9) return w;
    const start = Math.max(w.start, w.end - keepDur);
    return start < w.end ? { ...w, start } : w;
  });
}

function silenceBudget(prevWord, options) {
  const midLong = options.midLongSilence ?? options.longSilence;
  const midKeep = options.midKeepSilence ?? options.keepSilence;
  const sentenceEnd = !prevWord || prevWord.edge === 'start' || prevWord.edge === 'end' || isSentenceEndToken(prevWord.text);
  if (sentenceEnd) {
    return { limit: options.longSilence, keep: options.keepSilence };
  }
  return { limit: midLong, keep: midKeep };
}

/**
 * Trim gaps between kept words (and the edges). Mid-sentence hesitation
 * gaps use a tighter threshold than pauses after 。！？ so 0.4s stutters
 * are cleaned while a natural sentence break stays.
 */
export function trimLongSilences(words, duration, existingDeletes, options = DEFAULT_PLAN_OPTIONS) {
  const silenceDeletes = [];
  const keptWords = words.filter((w) => !coveredBy(existingDeletes || [], w));
  const anchors = [];
  if (keptWords.length) {
    if (keptWords[0].start > 0) anchors.push({ end: 0, start: 0, edge: 'start' });
    for (const w of keptWords) anchors.push(w);
    if (keptWords[keptWords.length - 1].end < duration) {
      anchors.push({ start: duration, end: duration, edge: 'end' });
    }
  } else if (duration > 0) {
    anchors.push({ start: 0, end: 0 }, { start: duration, end: duration });
  }

  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    const gapStart = a.end;
    const gapEnd = b.start;
    const gap = gapEnd - gapStart;
    const budget = silenceBudget(a, options);
    if (gap <= budget.limit + 1e-9) continue;
    const cutStart = gapStart + budget.keep;
    if (cutStart < gapEnd - 1e-4) {
      silenceDeletes.push({
        start: cutStart,
        end: gapEnd,
        reason: 'long-silence',
        kind: 'silence',
        text: '',
      });
    }
  }
  return silenceDeletes;
}

function collectFillerDeletes(words, options) {
  const fillerDeletes = [];
  const used = new Array(words.length).fill(false);
  for (let i = 0; i < words.length; i++) {
    if (used[i]) continue;
    const w = words[i];
    if (isCoreFiller(w, options)) {
      fillerDeletes.push({
        start: w.start,
        end: w.end,
        reason: 'filler',
        kind: 'filler',
        text: w.text,
      });
      used[i] = true;
      continue;
    }
    const span = hesitationSpanAt(words, i, options);
    if (span) {
      fillerDeletes.push({
        start: span.start,
        end: span.end,
        reason: 'filler',
        kind: 'filler',
        text: words.slice(span.startIdx, span.endIdx + 1).map((x) => x.text).join(''),
      });
      for (let j = span.startIdx; j <= span.endIdx; j++) used[j] = true;
    }
  }
  return fillerDeletes;
}

function contentIndex(words, used, existingDeletes) {
  const idx = [];
  for (let i = 0; i < words.length; i++) {
    if (used[i] || coveredBy(existingDeletes, words[i])) continue;
    if (!normalizeToken(words[i].text)) continue;
    idx.push(i);
  }
  return idx;
}

function collectNgramRepeats(words, existingDeletes, options) {
  const repeatDeletes = [];
  const maxN = options.repeatNgramMax || 6;
  const gapLim = options.repeatNgramGap ?? 0.8;
  const used = new Array(words.length).fill(false);
  for (let i = 0; i < words.length; i++) {
    if (coveredBy(existingDeletes, words[i])) used[i] = true;
  }
  for (let n = maxN; n >= 1; n--) {
    const idx = contentIndex(words, used, existingDeletes);
    for (let p = 0; p + 2 * n <= idx.length; p++) {
      let ok = true;
      for (let k = 0; k < n; k++) {
        const a = normalizeToken(words[idx[p + k]].text);
        const b = normalizeToken(words[idx[p + n + k]].text);
        if (!a || a !== b) { ok = false; break; }
      }
      if (!ok) continue;
      const firstLast = idx[p + n - 1];
      const secondFirst = idx[p + n];
      const gap = words[secondFirst].start - words[firstLast].end;
      if (gap > gapLim + 1e-9) continue;
      // Include a trailing comma after the first copy so 「下，下」 does not leave a lone 「，」.
      let endAt = firstLast;
      for (let j = firstLast + 1; j < secondFirst; j++) {
        if (!normalizeToken(words[j].text)) endAt = j;
        else break;
      }
      repeatDeletes.push({
        start: words[idx[p]].start,
        end: words[endAt].end,
        reason: 'repeat-word',
        kind: 'repeat',
        text: words.slice(idx[p], endAt + 1).map((w) => w.text).join(''),
      });
      for (let k = 0; k < n; k++) used[idx[p + k]] = true;
      for (let j = firstLast + 1; j <= endAt; j++) used[j] = true;
    }
  }
  return repeatDeletes;
}

function collectSentenceRetakes(sentences, options) {
  const repeatDeletes = [];
  const used = new Array(sentences.length).fill(false);
  const look = options.lookAheadSentences || 3;
  for (let i = 0; i < sentences.length; i++) {
    if (used[i] || !sentences[i].length) continue;
    const a = sentences[i];
    if (isRetakeCue(a)) continue;
    const ta = sentenceText(a);
    let matched = false;
    for (let step = 1; step <= look && i + step < sentences.length; step++) {
      const j = i + step;
      if (used[j] || !sentences[j].length) continue;
      const mid = [];
      let midOnlyCues = true;
      for (let m = i + 1; m < j; m++) {
        if (!sentences[m].length) continue;
        mid.push(sentences[m]);
        if (!isRetakeCue(sentences[m])) midOnlyCues = false;
      }
      if (step > 1 && !midOnlyCues) continue;
      const b = sentences[j];
      if (isRetakeCue(b)) continue;
      const tb = sentenceText(b);
      const gap = b[0].start - a[a.length - 1].end;
      if (retakeSimilar(ta, tb, options.sentenceRepeatSimilarity) && gap <= (options.sentenceRepeatGap ?? 5) + 1e-9) {
        repeatDeletes.push({
          start: a[0].start,
          end: a[a.length - 1].end,
          reason: 'repeat-sentence',
          kind: 'repeat',
          text: ta,
        });
        for (const cue of mid) {
          if (!isRetakeCue(cue)) continue;
          repeatDeletes.push({
            start: cue[0].start,
            end: cue[cue.length - 1].end,
            reason: 'retake-cue',
            kind: 'repeat',
            text: sentenceText(cue),
          });
          used[sentences.indexOf(cue)] = true;
        }
        used[i] = true;
        matched = true;
        break;
      }
      const aChars = charCount(ta);
      const bChars = charCount(tb);
      const shortEnough = a.length <= (options.falseStartMaxWords || 4) || aChars <= (options.falseStartMaxChars || 12);
      if (shortEnough && bChars > aChars && gap <= (options.falseStartGap ?? 4) + 1e-9) {
        const sa = normalizeToken(ta);
        const sb = normalizeToken(tb);
        const prefix = sa && sb.startsWith(sa);
        const head = sentenceText(b.slice(0, Math.min(b.length, a.length + 2)));
        if (prefix || retakeSimilar(ta, head, 0.72)) {
          repeatDeletes.push({
            start: a[0].start,
            end: a[a.length - 1].end,
            reason: 'false-start',
            kind: 'false-start',
            text: ta,
          });
          for (const cue of mid) {
            if (!isRetakeCue(cue)) continue;
            repeatDeletes.push({
              start: cue[0].start,
              end: cue[cue.length - 1].end,
              reason: 'retake-cue',
              kind: 'repeat',
              text: sentenceText(cue),
            });
          }
          used[i] = true;
          matched = true;
          break;
        }
      }
    }
    void matched;
  }
  return repeatDeletes;
}

/**
 * @param {unknown} transcript
 * @param {Partial<typeof DEFAULT_PLAN_OPTIONS> & { duration?: number, silences?: {start:number,end:number}[] }} [opts]
 */
export function planCuts(transcript, opts = {}) {
  const options = { ...DEFAULT_PLAN_OPTIONS, ...opts };
  let words = normalizeWords(transcript);
  const duration = Number.isFinite(opts.duration)
    ? opts.duration
    : (words.length ? Math.max(words[words.length - 1].end, opts.duration || 0) : (opts.duration || 0));

  let interiorSilences = [];
  if (Array.isArray(options.silences) && options.silences.length) {
    const shrunk = shrinkWordsBySilences(words, options.silences);
    words = shrunk.words;
    interiorSilences = shrunk.interior;
  }
  words = clampStretchedCjkWords(words, options);

  const fillerDeletes = collectFillerDeletes(words, options);
  const ngramDeletes = collectNgramRepeats(words, fillerDeletes, options);
  const remaining = words.filter((w) => !coveredBy([...fillerDeletes, ...ngramDeletes], w));
  const sentences = groupSentences(remaining, options);
  const sentenceDeletes = collectSentenceRetakes(sentences, options);
  const clauseGroups = groupSentences(remaining, {
    ...options,
    naturalPauseMax: Math.min(options.naturalPauseMax, options.clausePauseGap ?? 0.18),
  });
  const clauseDeletes = collectClauseRestarts(
    clauseGroups,
    [...fillerDeletes, ...ngramDeletes, ...sentenceDeletes],
    options,
  );

  const structuralDeletes = mergeRanges([...ngramDeletes, ...sentenceDeletes, ...clauseDeletes]);
  const structuralWordCount = words.filter((w) => coveredBy(structuralDeletes, w)).length;
  const structuralRatio = words.length ? structuralWordCount / words.length : 0;
  const messy = structuralDeletes.length >= options.messyFlagMinDeletes && structuralRatio >= options.messyDeleteWordRatio;

  /** @type {{type:string,message:string,ranges?:unknown[]}[]} */
  const flags = [];
  if (messy) {
    flags.push({
      type: 'messy-logic',
      message: '口播里重复和说错重来比较多。已剪掉明显的重复、半句重来和口头禅，请再看一遍方案确认。',
      ranges: structuralDeletes,
    });
  }

  const appliedWordDeletes = mergeRanges([...fillerDeletes, ...structuralDeletes, ...interiorSilences]);
  const silenceDeletes = trimLongSilences(words, duration, appliedWordDeletes, options);

  const deleteEvents = [...fillerDeletes, ...structuralDeletes, ...interiorSilences, ...silenceDeletes]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const deletes = mergeRanges(deleteEvents);
  const keptWords = words.filter((w) => !coveredBy(deletes, w));
  let keeps = keepRangesFromDeletes(deletes, duration);
  keeps = dropEmptyEdgeKeeps(keeps, keptWords);
  const cleanWords = mapWordsToClean(keptWords, keeps);
  const cleanDuration = keeps.reduce((s, k) => s + (k.end - k.start), 0);

  return {
    engine: 'rules',
    deleteEvents,
    options: {
      naturalPauseMin: options.naturalPauseMin,
      naturalPauseMax: options.naturalPauseMax,
      longSilence: options.longSilence,
      keepSilence: options.keepSilence,
      midLongSilence: options.midLongSilence,
      midKeepSilence: options.midKeepSilence,
      sentenceRepeatSimilarity: options.sentenceRepeatSimilarity,
      sentenceRepeatGap: options.sentenceRepeatGap,
      falseStartMaxChars: options.falseStartMaxChars,
      falseStartGap: options.falseStartGap,
    },
    sourceDuration: duration,
    cleanDuration,
    keeps,
    deletes,
    flags,
    needsReview: flags.some((f) => f.type === 'messy-logic'),
    cleanTranscript: cleanWords.map((w) => w.text).join(looksMostlyCjk(cleanWords) ? '' : ' '),
    sourceTranscript: words.map((w) => w.text).join(looksMostlyCjk(words) ? '' : ' '),
    words: cleanWords,
    sourceWordCount: words.length,
    cleanWordCount: cleanWords.length,
    llm: { used: false },
  };
}

function looksMostlyCjk(words) {
  const text = words.map((w) => w.text).join('');
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  return cjk >= text.length * 0.3;
}

function dropEmptyEdgeKeeps(keeps, words) {
  const hasWord = (k) => words.some((w) => w.end > k.start + 1e-4 && w.start < k.end - 1e-4);
  let list = keeps.slice();
  while (list.length && !hasWord(list[0])) list = list.slice(1);
  while (list.length && !hasWord(list[list.length - 1])) list = list.slice(0, -1);
  return list;
}

/**
 * Rebuild keeps / clean words after extra source-time deletes are added.
 * Re-trims long silences between the remaining kept words so a deleted
 * repeat or filler does not leave a combined dead gap.
 */
export function recomputePlanFromDeletes(plan, deleteEvents, sourceWords, options = {}) {
  const duration = Number(plan.sourceDuration) || 0;
  const words = sourceWords || [];
  const opts = { ...DEFAULT_PLAN_OPTIONS, ...(plan.options || {}), ...options };
  const contentEvents = (deleteEvents || []).filter((d) => !isSilenceDelete(d));
  const silenceDeletes = trimLongSilences(words, duration, contentEvents, opts);
  const events = [...contentEvents, ...silenceDeletes].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = mergeRanges(events);
  const keptWords = words.filter((w) => !coveredBy(merged, w));
  let keeps = keepRangesFromDeletes(merged, duration);
  keeps = dropEmptyEdgeKeeps(keeps, keptWords);
  const cleanWords = mapWordsToClean(keptWords, keeps);
  const cleanDuration = keeps.reduce((s, k) => s + (k.end - k.start), 0);
  return {
    ...plan,
    deletes: merged,
    deleteEvents: events,
    keeps,
    words: cleanWords,
    cleanDuration,
    cleanWordCount: cleanWords.length,
    sourceWordCount: words.length,
    cleanTranscript: cleanWords.map((w) => w.text).join(looksMostlyCjk(cleanWords) ? '' : ' '),
  };
}

export function formatPlanSummary(plan) {
  const del = plan.deletes || [];
  const by = {};
  for (const d of del) {
    const reason = String(d.reason || d.kind || 'other').split('+')[0];
    by[reason] = (by[reason] || 0) + 1;
  }
  const reasons = Object.entries(by).map(([k, v]) => `${k}×${v}`).join('，') || '无';
  const lines = [
    `源时长 ${plan.sourceDuration.toFixed(2)}s → 干净时长 ${plan.cleanDuration.toFixed(2)}s`,
    `保留 ${plan.keeps.length} 段，删除 ${del.length} 段（${reasons}）`,
    `词数 ${plan.sourceWordCount} → ${plan.cleanWordCount}`,
  ];
  if (plan.needsReview) {
    lines.push('需要人工看方案：口播重复较多，已剪掉明显的重复和口头禅，请再确认。');
  }
  for (const f of plan.flags || []) lines.push(`标记：${f.message}`);
  return lines.join('\n');
}
