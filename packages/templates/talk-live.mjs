/**
 * Load and seek the talking-head PIP (`video.talk-live`) without restarting it
 * on every preview frame. Chromium flashes the cam back to its empty #111
 * background when load() is called again, or when currentTime is assigned on
 * every tick (~60 fps) and each seek cancels the last.
 *
 * exact: look/export must land on the requested time. Live preview only seeks
 * on a real jump (a scrub); once a picture is there, the film host rolls the
 * video while it plays.
 */
export const TALK_SEEK_EPS = 0.08;
export const TALK_EXACT_EPS = 1 / 60;
export const TALK_LIVE_JUMP = 0.5;

export function talkSeekNeeded(v, want, exact) {
  /* exact look/export must land on the asked frame (~1/60s). 0.08 skipped
     nearby exact times in a range and the cam showed the previous picture. */
  const EPS = exact ? 1 / 60 : 0.08; // TALK_EXACT_EPS : TALK_SEEK_EPS
  const JUMP = 0.5;
  if (!v || !Number.isFinite(want)) return false;
  const here = Number(v.currentTime) || 0;
  const delta = Math.abs(here - want);
  const hasPicture = v.readyState >= 2;
  if (hasPicture && delta <= EPS && !v.seeking) return false;
  if (!exact && hasPicture && delta < JUMP) return false;
  if (v.seeking && Math.abs((v._talkSeekingTo ?? NaN) - want) <= EPS) return false;
  return true;
}

/**
 * Already-ingested unit pages from the black-inset fix call load() on every
 * frame() while readyState is still 0. Wrap once so a second load cannot
 * restart the fetch and flash the cam. Do not wrap currentTime: the film
 * host already intercepts that to roll footage during play.
 */
export function guardTalkLiveLoad(v) {
  if (!v || typeof v.load !== 'function' || v._talkLoadGuarded) return;
  v._talkLoadGuarded = true;
  const orig = v.load.bind(v);
  v.load = function guardedTalkLoad(...args) {
    if (this._talkKicked) return;
    this._talkKicked = true;
    return orig(...args);
  };
}

export function ensureTalkLive(v, want, exact) {
  if (!v || v.error) return;
  guardTalkLiveLoad(v);
  if (Number.isFinite(want)) v._talkWant = Math.max(0, want);
  const target = v._talkWant;
  if (!Number.isFinite(target)) return;

  if (v.preload === 'none') v.preload = 'auto';

  if (v.readyState === 0) {
    try { v.load(); } catch { /* no source */ }
  }

  if (!talkSeekNeeded(v, target, exact)) return;

  const apply = () => {
    if (v.error) return;
    const t = Number.isFinite(v._talkWant) ? v._talkWant : target;
    if (!talkSeekNeeded(v, t, exact)) return;
    v._talkSeekingTo = t;
    try { v.currentTime = t; } catch { /* not ready */ }
  };

  if (v.readyState >= 1) apply();
  else if (!v._talkSeekOnMeta) {
    v._talkSeekOnMeta = true;
    v.addEventListener('loadedmetadata', () => {
      v._talkSeekOnMeta = false;
      apply();
    }, { once: true });
  }
}

/** Self-contained copy inlined into a unit page (no module import there). */
export const TALK_LIVE_PAGE_RUNTIME = [talkSeekNeeded, guardTalkLiveLoad, ensureTalkLive]
  .map((fn) => fn.toString())
  .join('\n');

/**
 * The talking-head clock for this element. Already-ingested unit pages never
 * wrote `_talkWant`; they do set CONFIG.filmTime in frame(). Prefer that, or
 * a stale first kick keeps getting reused and the cam is sought backwards.
 */
export function talkTimeOf(v, win) {
  const filmT = Number(win?.CONFIG?.filmTime);
  if (Number.isFinite(filmT)) return filmT;
  if (Number.isFinite(v?._talkWant)) return v._talkWant;
  const here = Number(v?.currentTime);
  return Number.isFinite(here) ? here : undefined;
}
