/**
 * LLM refinement after the rule-engine plan.
 *
 * Needs KOUBO_LLM_API_KEY (or OPENAI_API_KEY) and KOUBO_LLM_BASE_URL.
 * Model: KOUBO_LLM_MODEL (default gpt6.2sol, resolved to the gateway id).
 * Without a key, the rule plan is returned unchanged.
 * Never log the key.
 *
 * The model sees the complete source word list with indices and exact
 * timestamps so it can mark NG retakes, stutters and fillers by word
 * index. Long transcripts are split into overlapping windows.
 */
import { hasLlmKey, llmConfig, chatCompletions, sanitizeErrorBody } from './openai-compat.mjs';
import { normalizeWords, recomputePlanFromDeletes, isClausePunctToken } from './plan.mjs';

export { hasLlmKey };

/**
 * How many extra cuts / seconds the LLM pass added on top of the rule plan.
 */
export function llmCutStats(rulePlan, nextPlan) {
  const extraSeconds = Math.max(0, Number(rulePlan?.cleanDuration || 0) - Number(nextPlan?.cleanDuration || 0));
  const ruleN = (rulePlan?.deleteEvents || rulePlan?.deletes || []).length;
  const nextN = (nextPlan?.deleteEvents || nextPlan?.deletes || []).length;
  return {
    extraCount: Math.max(0, nextN - ruleN),
    extraSeconds: Number(extraSeconds.toFixed(2)),
  };
}

/**
 * A user-facing progress line after the LLM step. Never includes secrets.
 */
export function describeLlmStep(plan) {
  const llm = plan?.llm || {};
  const extraCount = Number(llm.extraCount ?? llm.extraDeletes ?? 0);
  const extraSeconds = Number(llm.extraSeconds ?? 0);
  if (llm.used && llm.reason !== 'unparsed') {
    return {
      kind: 'used',
      message: `大模型逐词复核完成：新增裁掉 ${extraCount} 处（共裁掉 ${extraSeconds.toFixed(1)} 秒）`,
    };
  }
  if (llm.reason === 'no-key' || llm.reason === 'no-base-url') {
    return {
      kind: 'skipped',
      message: '未检测到可用的大模型配置，本次仅使用本地规则去废话（可在「模型」里配置 OpenAI 兼容接口后启用逐词精剪）',
    };
  }
  if (llm.reason === 'error' || llm.reason === 'unparsed' || (llm.used === false && llm.reason && llm.reason !== 'no-key' && llm.reason !== 'no-base-url')) {
    const why = sanitizeErrorBody(llm.message || llm.status || llm.note || llm.reason || 'error');
    return {
      kind: 'error',
      message: `大模型逐词复核失败（${why}），已回退到本地规则`,
    };
  }
  return {
    kind: 'skipped',
    message: '未检测到可用的大模型配置，本次仅使用本地规则去废话（可在「模型」里配置 OpenAI 兼容接口后启用逐词精剪）',
  };
}

/** Public llm status for plan.json / workflow.json (no secrets). */
export function publicLlmStatus(llm) {
  if (!llm || typeof llm !== 'object') return { used: false };
  return {
    used: Boolean(llm.used),
    reason: llm.reason || (llm.used ? 'ok' : 'no-key'),
    ...(llm.model ? { model: String(llm.model) } : {}),
    ...(llm.note ? { note: String(llm.note).slice(0, 400) } : {}),
    ...(llm.status ? { status: String(llm.status) } : {}),
    ...(llm.message ? { message: sanitizeErrorBody(llm.message) } : {}),
    extraCount: Number(llm.extraCount ?? llm.extraDeletes ?? 0),
    extraSeconds: Number(llm.extraSeconds ?? 0),
  };
}



export const LLM_WORD_WINDOW = 500;
export const LLM_WORD_OVERLAP = 80;
export const LLM_MAX_TOKENS = 4096;

export const LLM_SYSTEM_PROMPT = `你是口播剪辑顾问。你会看到带逐词时间码和词序号的完整转写，以及规则引擎已经给出的删除方案。请在此基础上补出仍应剪掉的片段，不要重排镜头顺序。

硬性规则：
- 时间码都是源视频秒数；词序号是 0 起的源词下标，闭区间。
- 删除时优先给出 startIdx 与 endIdx（闭区间）。系统会把它们对齐到这些词的精确起止时间，不要自己估算秒数。也可以同时给 start/end 秒数。
- 中文转写常常是单字一个词，逗号、顿号、句号往往是单独的词。删口误或重说时，必须把紧跟的逗号「，」一并放进 startIdx–endIdx，不要留下悬空逗号。
- 句号（。！？）之后 0.2～0.5 秒的自然换气必须保留，不要当成卡顿去剪。
- 必须主动标出这些应删内容（即使整段口播 NG 很多、比较乱，也不要放弃不剪）：
  1. NG 重来 / 重复句 / 只说了一半的假开头：只保留最后一次完整、最好的那遍，删掉前面中断或重复的遍，以及「不对/重来/再来/算了」这类重来标记。
  2. 口吃和叠词，例如「这个这个」「就是就是」「我我我想说」。
  3. 口头禅和犹豫停顿：嗯、啊、呃、额，以及作为拖延而不是句法成分的「那个」「就是」。
  4. 句中犹豫：说话人停下来想、然后重说或稍改措辞（「就是说…就是那个…」「我们可以…其实可以…」），以及停顿前一两个词的假开头。只保留最后完整的说法。
  5. 口误改口 / 音近词自我纠正：必须逐对检查由逗号或短停顿隔开的相邻分句。若后一分句开头用音近或形近的词纠正前一分句末尾的口误，只删口误那几个字和它后面的逗号，保留口误前的上下文和纠正后的说法。
     例（词格式与你看到的相同）：
     [0 0.00-0.20 平] [1 0.20-0.40 台] [2 0.40-0.60 单] [3 0.60-0.80 月] [4 0.80-1.00 就] [5 1.00-1.20 下] [6 1.20-1.40 降] [7 1.40-1.60 了] [8 1.60-1.70 ，] [9 1.80-2.00 下] [10 2.00-2.20 架] [11 2.20-2.40 了] [12 2.40-2.60 一] [13 2.60-2.80 万] [14 2.80-3.00 四] [15 3.00-3.20 千] [16 3.20-3.40 部] [17 3.40-3.50 。]
     正确删除：{"startIdx":5,"endIdx":8,"reason":"oral-slip","text":"下降了，"}
     剪完应读作「平台单月就下架了一万四千部。」不要把「平台单月就」一起删掉。
     同理：「我们看到了，看见了一只猫。」只删「看到了，」，剪完应读作「我们看见了一只猫。」主语和状语必须保留。口误只改谓语时，不要把前面的主语一并删掉。
  6. 同义重说 / 换词重说 / 同前缀补全：前一分句较短、没说完或较拗口，后一分句用相同开头把意思说完整。删掉前面较短的那一截和逗号，保留后面完整的说法。
     例：
     [0 0.00-0.20 按] [1 0.20-0.40 月] [2 0.40-0.60 定] [3 0.60-0.70 ，] [4 0.80-1.00 按] [5 1.00-1.20 月] [6 1.20-1.40 去] [7 1.40-1.60 收] [8 1.60-1.80 订] [9 1.80-2.00 阅] [10 2.00-2.20 费] [11 2.20-2.30 ，] [12 2.40-2.60 这] [13 2.60-2.80 个] [14 2.80-3.00 就] [15 3.00-3.20 叫] [16 3.20-3.40 做] [17 3.40-3.70 VS] [18 3.70-4.10 Star] [19 4.10-4.20 。]
     正确删除：{"startIdx":0,"endIdx":3,"reason":"rephrase","text":"按月定，"}
     剪完应读作「按月去收订阅费，这个就叫做VS Star。」
  7. 重复表达：连续两句意思完全一样，前面啰嗦、后面干净，删前面整句（含逗号或句号），留后面干净的那句。
- 不要删这些故意表达（对比、并列、递进、列举），即使相邻分句有相同的字，即使前文刚出现过类似的口误纠正：
  「不是下降了，而是下架了」
  「按月买，按年买」
  「不仅便宜，而且质量好」
  「第一看数据，第二看趋势」
  「不是A，而是B」整句必须保留，不要当成「重复纠正句」删掉。
- 不要删正常叙事、完整句子，或作为语法一部分的「就是/然后」。
- needsReview 只是提示标记：仅当内容真正语无伦次、需要改结构或重排时设为 true。即使 needsReview 为 true，也必须把上面这些明显该剪的片段写进 additionalDeletes，不要因为 NG 多就输出空删除。
- 只返回一个 JSON 对象，不要 Markdown，不要解释。

JSON 形状：
{"smooth":true,"needsReview":false,"reason":"简短中文说明","additionalDeletes":[{"startIdx":0,"endIdx":3,"reason":"retake","text":""}]}`;

const SYSTEM = LLM_SYSTEM_PROMPT;

/**
 * @param {object} plan
 * @param {object} [opts]
 * @param {(plan: object, ctx: object) => Promise<object|void>} [opts.refiner]
 * @param {object} [opts.env]
 * @param {object|string} [opts.transcript]
 * @param {typeof fetch} [opts.fetchImpl]
 */
export async function refinePlanWithLlm(plan, opts = {}) {
  const env = opts.env || process.env;
  if (typeof opts.refiner === 'function') {
    const refined = await opts.refiner(plan, { transcript: opts.transcript, env: redact(env) });
    if (refined && typeof refined === 'object') {
      return { ...refined, engine: refined.engine || 'rules+llm', llm: { used: true, reason: 'refiner' } };
    }
  }
  if (!hasLlmKey(env)) {
    return { ...plan, llm: { used: false, reason: 'no-key' } };
  }
  const cfg = llmConfig(env);
  if (!cfg.baseUrl) {
    return { ...plan, llm: { used: false, reason: 'no-base-url' } };
  }

  const sourceWords = normalizeWords(opts.transcript);
  try {
    const windows = chunkWordWindows(sourceWords, {
      size: opts.windowSize || LLM_WORD_WINDOW,
      overlap: opts.windowOverlap || LLM_WORD_OVERLAP,
    });
    const collected = [];
    const notes = [];
    let model;
    let anyParsed = false;
    let anyNeedsReview = Boolean(plan.needsReview);
    for (const win of windows) {
      const user = buildUserMessage(plan, opts.transcript, sourceWords, win);
      const { content, model: usedModel } = await chatCompletions({
        env,
        fetchImpl: opts.fetchImpl,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: user },
        ],
        temperature: 0,
        maxTokens: opts.maxTokens || LLM_MAX_TOKENS,
        timeoutMs: opts.timeoutMs,
      });
      model = usedModel || model;
      const verdict = parseVerdict(content);
      if (!verdict) {
        notes.push(`window ${win.startIdx}-${win.endIdx} unparsed`);
        continue;
      }
      anyParsed = true;
      if (verdict.needsReview || verdict.smooth === false) anyNeedsReview = true;
      if (typeof verdict.reason === 'string' && verdict.reason) notes.push(verdict.reason.slice(0, 400));
      collected.push(...normalizeExtraDeletes(verdict.additionalDeletes, plan.sourceDuration, sourceWords));
    }
    if (!anyParsed) {
      return {
        ...plan,
        engine: 'rules',
        llm: { used: true, reason: 'unparsed', model, note: '模型返回无法解析为 JSON，已保留规则方案。' },
      };
    }
    const verdict = {
      needsReview: anyNeedsReview,
      reason: notes.filter(Boolean).join('；').slice(0, 400),
      additionalDeletes: collected,
    };
    return applyVerdict(plan, verdict, opts.transcript, model, sourceWords);
  } catch (err) {
    const status = err.status ? `HTTP ${err.status}` : err.code || 'error';
    return {
      ...plan,
      engine: 'rules',
      llm: {
        used: false,
        reason: 'error',
        status,
        message: sanitizeErrorBody(err.message || String(err)),
      },
    };
  }
}

/**
 * Compact per-word transcript with global indices and exact timestamps,
 * grouped into utterance lines with pause annotations.
 */
export function formatWordTimedTranscript(words, { pauseGap = 0.5, from = 0, to } = {}) {
  const list = words || [];
  const end = to == null ? list.length - 1 : to;
  const lines = [];
  let buf = [];
  const flush = () => {
    if (buf.length) lines.push(buf.join(' '));
    buf = [];
  };
  let prev;
  for (let i = Math.max(0, from); i <= end && i < list.length; i++) {
    const w = list[i];
    if (prev) {
      const gap = w.start - prev.end;
      if (gap >= pauseGap) {
        flush();
        lines.push(`(pause ${gap.toFixed(2)}s)`);
      }
    }
    const text = String(w.text || '').replace(/\s+/g, '');
    buf.push(`[${i} ${fmtTime(w.start)}-${fmtTime(w.end)} ${text}]`);
    prev = w;
  }
  flush();
  return lines.join('\n');
}

function fmtTime(t) {
  const n = Number(t);
  if (!Number.isFinite(n)) return '0.00';
  return n.toFixed(2);
}

export function chunkWordWindows(words, { size = LLM_WORD_WINDOW, overlap = LLM_WORD_OVERLAP } = {}) {
  const n = (words || []).length;
  if (n === 0) return [{ startIdx: 0, endIdx: -1 }];
  if (n <= size + Math.floor(overlap / 2)) return [{ startIdx: 0, endIdx: n - 1 }];
  const windows = [];
  let i = 0;
  while (i < n) {
    const startIdx = i;
    const endIdx = Math.min(n - 1, i + size - 1);
    windows.push({ startIdx, endIdx });
    if (endIdx >= n - 1) break;
    i = Math.max(i + 1, endIdx + 1 - overlap);
  }
  return windows;
}

export function buildUserMessage(plan, transcript, sourceWords, window) {
  const words = sourceWords || normalizeWords(transcript);
  const win = window || { startIdx: 0, endIdx: words.length - 1 };
  const events = (plan.deleteEvents || plan.deletes || [])
    .filter((d) => rangesOverlap(d, words[win.startIdx], words[win.endIdx]))
    .map((d) => ({
      start: Number(d.start?.toFixed?.(2) ?? d.start),
      end: Number(d.end?.toFixed?.(2) ?? d.end),
      reason: d.reason || d.kind,
      text: d.text || '',
    }));
  const text = typeof transcript === 'string'
    ? transcript
    : (transcript?.text || plan.sourceTranscript || plan.cleanTranscript || '');
  const payload = {
    sourceDuration: plan.sourceDuration,
    cleanDuration: plan.cleanDuration,
    alreadyNeedsReview: Boolean(plan.needsReview),
    window: { startIdx: win.startIdx, endIdx: win.endIdx, wordCount: words.length },
    sourceTranscript: text,
    cleanTranscript: plan.cleanTranscript || '',
    wordTimedTranscript: formatWordTimedTranscript(words, { from: win.startIdx, to: win.endIdx }),
    ruleDeletes: events,
  };
  return JSON.stringify(payload);
}

function rangesOverlap(d, first, last) {
  if (!d || !first || !last) return true;
  return !(d.end < first.start - 1e-4 || d.start > last.end + 1e-4);
}

export function parseVerdict(content) {
  const raw = String(content || '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const jsonText = (fenced ? fenced[1] : raw).trim();
  const start = jsonText.indexOf('{');
  const end = jsonText.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(jsonText.slice(start, end + 1));
    if (!obj || typeof obj !== 'object') return null;
    return obj;
  } catch {
    // Truncated JSON: try to salvage a trailing additionalDeletes array.
    try {
      const sliced = jsonText.slice(start);
      const key = '"additionalDeletes"';
      const at = sliced.lastIndexOf(key);
      if (at < 0) return null;
      const arrStart = sliced.indexOf('[', at);
      if (arrStart < 0) return null;
      let depth = 0, endArr = -1;
      for (let i = arrStart; i < sliced.length; i++) {
        const ch = sliced[i];
        if (ch === '[') depth += 1;
        else if (ch === ']') {
          depth -= 1;
          if (depth === 0) { endArr = i; break; }
        }
      }
      if (endArr < 0) return null;
      const arr = JSON.parse(sliced.slice(arrStart, endArr + 1));
      return { smooth: true, needsReview: false, reason: 'truncated', additionalDeletes: arr };
    } catch {
      return null;
    }
  }
}

function applyVerdict(plan, verdict, transcript, model, sourceWords) {
  const needsReview = Boolean(verdict.needsReview) || verdict.smooth === false;
  const reason = typeof verdict.reason === 'string' ? verdict.reason.slice(0, 400) : '';
  const flags = [...(plan.flags || [])];
  if (needsReview && !flags.some((f) => f.type === 'messy-logic')) {
    flags.push({
      type: 'messy-logic',
      message: reason || '大模型认为口播逻辑较乱，已剪掉明显的重复和口头禅，请再看一遍方案确认。',
    });
  }

  let next = {
    ...plan,
    flags,
    needsReview: Boolean(plan.needsReview) || needsReview,
    engine: 'rules+llm',
    llm: {
      used: true,
      reason: needsReview ? 'review' : 'ok',
      model,
      note: reason,
    },
  };

  const words = sourceWords || normalizeWords(transcript) || [];
  const extras = expandDeletesToPunctuation(
    normalizeExtraDeletes(verdict.additionalDeletes, plan.sourceDuration, words),
    words,
  );
  if (!extras.length) return next;
  if (!words.length) {
    next.llm = { ...next.llm, reason: needsReview ? 'review' : 'ok-no-source-words', note: reason };
    return next;
  }
  const events = [...(plan.deleteEvents || plan.deletes || []), ...extras];
  next = recomputePlanFromDeletes(next, events, words);
  next.engine = 'rules+llm';
  const stats = llmCutStats(plan, next);
  next.llm = {
    used: true,
    reason: needsReview ? 'review' : 'ok',
    model,
    note: reason,
    extraDeletes: extras.length,
    extraCount: stats.extraCount,
    extraSeconds: stats.extraSeconds,
  };
  return next;
}

/**
 * Normalize model-proposed deletes. Prefer startIdx/endIdx (inclusive,
 * 0-based into the source word list) and snap them to exact word times.
 * Legacy {start, end} timestamp ranges are still accepted.
 */
export function normalizeExtraDeletes(list, duration, sourceWords = []) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const cap = Number(duration) || 0;
  const words = Array.isArray(sourceWords) ? sourceWords : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let start = Number(item.start);
    let end = Number(item.end);
    const hasIdx = Number.isInteger(item.startIdx) || Number.isInteger(item.endIdx)
      || Number.isInteger(item.start_idx) || Number.isInteger(item.end_idx);
    if (hasIdx && words.length) {
      const loIdx = clampIdx(item.startIdx ?? item.start_idx ?? 0, words.length);
      const hiIdx = clampIdx(item.endIdx ?? item.end_idx ?? loIdx, words.length);
      const a = Math.min(loIdx, hiIdx);
      let b = Math.max(loIdx, hiIdx);
      while (b + 1 < words.length && isClausePunctToken(words[b + 1].text)) b += 1;
      start = words[a].start;
      end = words[b].end;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const lo = Math.max(0, start);
    const hi = cap ? Math.min(cap, end) : end;
    if (hi - lo < 0.02) continue;
    out.push({
      start: lo,
      end: hi,
      reason: String(item.reason || 'llm').slice(0, 40),
      kind: String(item.reason || 'llm').slice(0, 40),
      text: String(item.text || '').slice(0, 80),
    });
  }
  return expandDeletesToPunctuation(out, words);
}

/**
 * If a delete ends just before a standalone comma / enumeration mark,
 * swallow that mark so a mid-clause cut does not leave a dangling 「，」.
 * Never auto-extends over sentence-end punctuation (。！？).
 */
export function expandDeletesToPunctuation(deletes, sourceWords = []) {
  const words = Array.isArray(sourceWords) ? sourceWords : [];
  if (!words.length || !Array.isArray(deletes)) return deletes || [];
  return deletes.map((d) => {
    if (!d || !Number.isFinite(d.start) || !Number.isFinite(d.end)) return d;
    let end = d.end;
    let last = -1;
    for (let i = 0; i < words.length; i++) {
      if (words[i].start < end - 1e-4 && words[i].end > d.start + 1e-4) last = i;
    }
    if (last < 0) return d;
    let j = last + 1;
    while (j < words.length && isClausePunctToken(words[j].text)) {
      end = Math.max(end, words[j].end);
      j += 1;
    }
    return end > d.end + 1e-9 ? { ...d, end } : d;
  });
}

function clampIdx(value, n) {
  const i = Number(value);
  if (!Number.isFinite(i)) return 0;
  return Math.max(0, Math.min(n - 1, Math.trunc(i)));
}

function redact(env) {
  const out = {};
  for (const k of Object.keys(env || {})) {
    if (/key|token|secret|password/i.test(k)) out[k] = '[present]';
  }
  return out;
}
