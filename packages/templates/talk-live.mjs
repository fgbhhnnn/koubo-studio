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

/** Prefer the element's real pixels, then the face track, then a 9:16 fallback. */
export function talkMediaSize(target, track) {
  const vw = Number(target?.videoWidth || target?.naturalWidth || 0);
  const vh = Number(target?.videoHeight || target?.naturalHeight || 0);
  if (vw > 0 && vh > 0) return { w: vw, h: vh };
  const tw = Number(track?.width || 0);
  const th = Number(track?.height || 0);
  if (tw > 0 && th > 0) return { w: tw, h: th };
  return { w: 720, h: 1280 };
}

function _clamp(x, a = 0, b = 1) {
  return Math.max(a, Math.min(b, x));
}

function _lerp(a, b, t) {
  return a + (b - a) * t;
}

const FACE_FALLBACK = { cx: .5, cy: .42, h: .28 };

/** Interpolate CONFIG.kouboFace at a talking-head clock, same as classic lib.js. */
export function kouboFaceValue(track, clock, fallback = FACE_FALLBACK) {
  if (!track || !Array.isArray(track.cx) || !track.cx.length) return fallback;
  const n = track.cx.length;
  const times = Array.isArray(track.t) && track.t.length === n
    ? track.t
    : Array.isArray(track.f) && track.f.length === n
      ? track.f.map((f) => (Number(f) - 1) / (track.fps || 60))
      : null;
  if (!times) return fallback;
  const t = Math.max(0, Number(clock) || 0);
  let i0 = 0, i1 = n - 1;
  if (t <= times[0]) i1 = 0;
  else if (t >= times[n - 1]) i0 = n - 1;
  else {
    while (i1 - i0 > 1) {
      const md = (i0 + i1) >> 1;
      if (times[md] <= t) i0 = md;
      else i1 = md;
    }
  }
  const a = times[i0], b = times[i1], x = b > a ? _clamp((t - a) / (b - a)) : 0;
  const value = {
    cx: _lerp(track.cx[i0], track.cx[i1], x),
    cy: _lerp(track.cy[i0], track.cy[i1], x),
    h: _lerp(track.h[i0], track.h[i1], x),
  };
  return Object.values(value).every(Number.isFinite) && value.h > 0 ? value : fallback;
}

/**
 * Cover-zoom the talking-head into a cam box, keeping the media's natural
 * aspect (never squish) and framing the face the same way classic camAt does.
 */
export function talkCamLayout(boxW, boxH, mediaW, mediaH, face, zoomK = 1) {
  const f = face && face.h > 0 ? face : FACE_FALLBACK;
  const W = Number(boxW), H = Number(boxH), sw = Number(mediaW), sh = Number(mediaH);
  if (!(W > 0 && H > 0 && sw > 0 && sh > 0)) return null;
  const cover = Math.max(W / sw, H / sh);
  const want = (H * .44) / (Math.max(f.h, .08) * sh * cover);
  const z = _lerp(1, _clamp(want, 1, 2.6), _clamp(zoomK, 0, 1));
  const iw = sw * cover * z, ih = sh * cover * z;
  const ox = _clamp(W / 2 - f.cx * iw, W - iw, 0);
  const oy = _clamp(H * .56 - f.cy * ih, H - ih, 0);
  return { left: ox, top: oy, width: iw, height: ih, objectFit: 'cover', zoom: z };
}

const ASPECT_SLACK = 0.02;

/** True when a baked camAt left object-fit:fill or a box whose ratio is not the media's. */
export function talkLiveNeedsLayout(v, size) {
  if (!v?.style) return false;
  if ((v.style.objectFit || '') === 'fill') return true;
  const iw = parseFloat(v.style.width), ih = parseFloat(v.style.height);
  if (!(iw > 0 && ih > 0 && size?.w > 0 && size?.h > 0)) return false;
  const mediaRatio = size.w / size.h;
  if (!(mediaRatio > 0)) return false;
  return Math.abs(iw / ih - mediaRatio) / mediaRatio > ASPECT_SLACK;
}

/**
 * After a unit page frames `video.talk-live`, undo a legacy camAt that used
 * object-fit:fill and/or a 720×1280 fallback box. Does not load() or seek.
 */
function talkZoomK(v, box, size) {
  const round = typeof box.classList?.contains === 'function' && box.classList.contains('round');
  if (round) return 1;
  const sm = box.parentElement?._sm;
  if (sm != null && Number.isFinite(Number(sm))) return Number(sm);
  /* baked camAt only wrote zoom styles when k>0; a leftover absolute box means zoom */
  if (talkLiveNeedsLayout(v, size) || (v.style && v.style.position === 'absolute')) return 1;
  return 0;
}

function clearTalkLiveLayout(v) {
  if (!v?.style) return false;
  if (!(v.style.position || v.style.objectFit || v.style.width || v.style.height || v.style.left || v.style.top)) {
    return false;
  }
  v.style.position = '';
  v.style.left = '';
  v.style.top = '';
  v.style.width = '';
  v.style.height = '';
  v.style.maxWidth = '';
  v.style.objectFit = '';
  return true;
}

export function layoutTalkLive(v) {
  if (!v?.style) return false;
  const box = (typeof v.closest === 'function' ? v.closest('.cam') : null) || v.parentElement;
  if (!box) return false;
  const win = v.ownerDocument?.defaultView;
  const track = win?.CONFIG?.kouboFace;
  const size = talkMediaSize(v, track);
  const zoomK = talkZoomK(v, box, size);
  if (zoomK <= 0) return clearTalkLiveLayout(v);
  const W = Number(box.offsetWidth || 0);
  const H = Number(box.offsetHeight || 0);
  if (!(W > 0 && H > 0)) return false;
  const clock = Number(win?.CONFIG?.filmTime);
  const face = kouboFaceValue(track, clock);
  const layout = talkCamLayout(W, H, size.w, size.h, face, zoomK);
  if (!layout) return false;
  v.style.position = 'absolute';
  v.style.left = `${layout.left.toFixed(1)}px`;
  v.style.top = `${layout.top.toFixed(1)}px`;
  v.style.width = `${layout.width.toFixed(1)}px`;
  v.style.height = `${layout.height.toFixed(1)}px`;
  v.style.maxWidth = 'none';
  v.style.objectFit = 'cover';
  return true;
}
