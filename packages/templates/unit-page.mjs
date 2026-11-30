/**
 * OpenFilm scene page for one bound classic-performance unit.
 * The page exposes window.film.frame(t) on the clip's output clock; mapSource
 * warps that onto the authored choreography clock (speech-aligned at assign
 * time). Talk audio stays on the film timeline, never in this page.
 */
import { PACK_PLAIN_TEXT_RUNTIME } from './bind-unit.mjs';

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeJs(value) {
  return JSON.stringify(value);
}

/**
 * @param {{
 *   clip: object,
 *   talkRel?: string,
 *   seqMedia?: Record<string, string>,
 *   boundScript: string,
 *   faceTrack?: object | null,
 * }} opts
 */
export function renderUnitPage(opts) {
  const clip = opts.clip;
  const duration = Number(clip.duration);
  const at = Number(clip.at) || 0;
  const sourceEnd = Number(clip.sourceEnd);
  const talkRel = opts.talkRel || '';
  const seqMedia = opts.seqMedia || {};
  const boundScript = opts.boundScript;
  const clock = clip.clock || { segments: [] };
  const faceTrack = opts.faceTrack || null;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1920, height=1080">
<title>${escapeHtml(clip.id || 'unit')}</title>
<link rel="stylesheet" href="classic-runtime/style.css">
</head>
<body>
<div id="world"></div>
<div id="fx"></div>
<script src="classic-runtime/config.js"></script>
<script>
window.CONFIG = Object.assign(window.CONFIG || {}, {
  hideOfficialBadge: true,
  showOfficialBadge: false,
  brand: '',
  account: '',
  repoUrl: '',
  end: ${JSON.stringify(sourceEnd)},
  talkFrames: 0,
  filmTalkSrc: ${escapeJs(talkRel)},
  filmTalkOffset: ${JSON.stringify(at)},
  seqMedia: ${escapeJs(seqMedia)},
  kouboFace: ${escapeJs(faceTrack)}
});
</script>
<script src="classic-runtime/lib.js"></script>
<script src="classic-runtime/motion.js"></script>
<script>
${PACK_PLAIN_TEXT_RUNTIME}
</script>
<script>
${boundScript}
</script>
<script src="classic-runtime/main.js"></script>
<script>
const CLOCK = ${escapeJs(clock)};
function mapSource(t) {
  const segs = CLOCK.segments || [];
  if (!segs.length) return (CLOCK.sourceStart || 0) + Math.max(0, t);
  for (const seg of segs) {
    if (t <= seg.out1 + 1e-9) {
      if (seg.hold || seg.out1 - seg.out0 < 1e-9) return seg.src0;
      const u = (t - seg.out0) / (seg.out1 - seg.out0);
      return seg.src0 + u * (seg.src1 - seg.src0);
    }
  }
  const last = segs[segs.length - 1];
  return last.hold ? last.src0 : last.src1;
}
function syncTalk(filmT) {
  const src = window.CONFIG && window.CONFIG.filmTalkSrc;
  if (!src) return;
  document.querySelectorAll('.cam').forEach((cam) => {
    const box = cam.classList.contains('cam') ? cam : (cam.querySelector('.cam') || cam.firstElementChild || cam);
    let v = box.querySelector('video.talk-live');
    if (!v) {
      v = document.createElement('video');
      v.className = 'talk-live';
      v.muted = true;
      v.playsInline = true;
      v.setAttribute('muted', '');
      v.setAttribute('playsinline', '');
      /* created only when this page is framed, so a film of many units does not
         open a talk decoder in every iframe as the document is parsed */
      v.preload = 'none';
      v.src = src;
      box.appendChild(v);
    }
    if (!Number.isFinite(filmT)) return;
    const next = Math.max(0, filmT);
    v._talkWant = next;
    /* preload=none plus currentTime does not start a fetch in Chromium, so the
       cam stays at its #111 background. Load now that the page is framed, and
       seek only once metadata is ready (load() resets currentTime). */
    if (v.preload === 'none') v.preload = 'auto';
    const seek = () => {
      try { v.currentTime = v._talkWant; } catch { /* seek before metadata */ }
    };
    /* load() resets currentTime; attach the seek after it returns, or the
       loadedmetadata fired during load would be overwritten back to 0 */
    if (v.readyState === 0) {
      try { v.load(); } catch {}
    }
    if (v.readyState >= 1) seek();
    else v.addEventListener('loadedmetadata', seek, { once: true });
  });
}
function talkWait() {
  const videos = Array.prototype.slice.call(document.querySelectorAll('video.talk-live'));
  return Promise.all(videos.map((v) => {
    const want = v._talkWant;
    if (v.error) return null;
    if (v.readyState >= 2 && !v.seeking && Number.isFinite(want) && Math.abs((v.currentTime || 0) - want) <= 0.12) return null;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        v.removeEventListener('seeked', onReady);
        v.removeEventListener('loadeddata', onReady);
        v.removeEventListener('loadedmetadata', onReady);
        v.removeEventListener('error', done);
        resolve();
      };
      const onReady = () => {
        if (v.error) { done(); return; }
        if (Number.isFinite(v._talkWant) && v.readyState >= 1 && Math.abs((v.currentTime || 0) - v._talkWant) > 0.12) {
          try { v.currentTime = v._talkWant; } catch {}
          return;
        }
        if (v.readyState >= 2) done();
      };
      const timer = setTimeout(done, 8000);
      v.addEventListener('seeked', onReady);
      v.addEventListener('loadeddata', onReady);
      v.addEventListener('loadedmetadata', onReady);
      v.addEventListener('error', done, { once: true });
    });
  }));
}
function whenReady() {
  const render = window.renderAt;
  const wait = window.imgWait;
  window.film = {
    duration: ${JSON.stringify(duration)},
    width: 1920,
    height: 1080,
    frame(t) {
      const filmT = (window.CONFIG.filmTalkOffset || 0) + t;
      window.CONFIG.filmTime = filmT;
      const srcT = mapSource(t);
      if (typeof render === 'function') render(srcT);
      syncTalk(filmT);
      const imgs = typeof wait === 'function' ? wait() : null;
      const talk = talkWait();
      if (imgs && typeof imgs.then === 'function') return Promise.all([imgs, talk]);
      return talk;
    }
  };
}
if (window.READY && typeof window.READY.then === 'function') {
  window.READY.then(whenReady);
} else {
  whenReady();
}
</script>
</body>
</html>
`;
}
