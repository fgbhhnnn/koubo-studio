import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTalkLive, guardTalkLiveLoad, talkTimeOf, TALK_LIVE_PAGE_RUNTIME } from '../talk-live.mjs';
import { renderUnitPage } from '../index.mjs';

function fakeVideo(t = 0) {
  const listeners = {};
  let time = t;
  const v = {
    preload: 'none',
    readyState: 0,
    seeking: false,
    error: null,
    loads: 0,
    seeks: 0,
    addEventListener(ev, fn) {
      (listeners[ev] ||= []).push(fn);
    },
    removeEventListener(ev, fn) {
      listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn);
    },
    load() {
      this.loads += 1;
    },
    emit(ev) {
      for (const fn of [...(listeners[ev] || [])]) fn();
    },
    listenerCount(ev) {
      return (listeners[ev] || []).length;
    },
  };
  Object.defineProperty(v, 'currentTime', {
    get() { return time; },
    set(x) {
      v.seeks += 1;
      time = x;
    },
    configurable: true,
  });
  /* advance the playhead without counting as a seek kick */
  v.rollTo = (x) => { time = x; };
  return v;
}

test('unit pages inline the same load-once runtime', () => {
  const html = renderUnitPage({
    clip: { id: 'unit-01', duration: 8, at: 0, sourceEnd: 8, clock: { segments: [] } },
    talkRel: '../assets/talking-clean.mp4',
    boundScript: 'function renderAt() {}',
  });
  assert.match(html, /function ensureTalkLive/);
  assert.match(html, /_talkKicked/);
  assert.match(html, /ensureTalkLive\(v, Math\.max\(0, filmT\), false\)/);
  assert.equal(TALK_LIVE_PAGE_RUNTIME.includes('function ensureTalkLive'), true);
});

test('paused: repeated frame ticks at the same time load once and seek once', () => {
  const v = fakeVideo(0);
  for (let i = 0; i < 60; i++) ensureTalkLive(v, 1.16, false);
  assert.equal(v.loads, 1, 'must not call load() every frame while metadata is pending');
  assert.equal(v.listenerCount('loadedmetadata'), 1, 'must not stack a seek listener every frame');
  assert.equal(v.seeks, 0, 'must wait for metadata before seeking');

  v.readyState = 4;
  v.emit('loadedmetadata');
  assert.equal(v.seeks, 1);
  assert.ok(Math.abs(v.currentTime - 1.16) < 1e-9);

  for (let i = 0; i < 60; i++) ensureTalkLive(v, 1.16, false);
  assert.equal(v.loads, 1);
  assert.equal(v.seeks, 1, 'must not seek again when already on the requested frame');
});

test('playback ticks do not load or seek every frame once a picture is there', () => {
  const v = fakeVideo(1);
  v.preload = 'auto';
  v.readyState = 4;
  v._talkKicked = true;
  for (let i = 0; i < 60; i++) {
    const t = 1 + i / 60;
    v.rollTo(t);
    ensureTalkLive(v, t, false);
  }
  assert.equal(v.loads, 0);
  assert.equal(v.seeks, 0, 'steady playback must not assign currentTime every tick');
});

test('a live lag under the jump threshold does not seek every frame', () => {
  const v = fakeVideo(1);
  v.preload = 'auto';
  v.readyState = 4;
  v._talkKicked = true;
  /* playhead stuck, want advances by 1/60 each tick — the PR #14 path would seek ~60 times */
  for (let i = 0; i < 24; i++) ensureTalkLive(v, 1 + i / 60, false);
  assert.equal(v.seeks, 0);
  assert.equal(v.loads, 0);
});

test('a live scrub jumps once, then later ticks stay put', () => {
  const v = fakeVideo(1);
  v.preload = 'auto';
  v.readyState = 4;
  v._talkKicked = true;
  ensureTalkLive(v, 12, false);
  assert.equal(v.seeks, 1);
  v.rollTo(12);
  v.seeking = false;
  for (let i = 0; i < 30; i++) ensureTalkLive(v, 12 + i / 60, false);
  assert.equal(v.seeks, 1);
  assert.equal(v.loads, 0);
});

test('exact frames still seek to the requested time', () => {
  const v = fakeVideo(0);
  v.preload = 'auto';
  v.readyState = 4;
  v._talkKicked = true;
  ensureTalkLive(v, 15.73, true);
  assert.equal(v.seeks, 1);
  assert.ok(Math.abs(v.currentTime - 15.73) < 1e-9);
  for (let i = 0; i < 10; i++) ensureTalkLive(v, 15.73, true);
  assert.equal(v.seeks, 1, 'repeated exact frame(t) at the same t must not re-seek');
  ensureTalkLive(v, 15.756, true);
  assert.equal(v.seeks, 2, 'a later exact frame a fraction of a second on must still seek');
  assert.ok(Math.abs(v.currentTime - 15.756) < 1e-9);
});

test('already seeking to the same target does not assign currentTime again', () => {
  const v = fakeVideo(0);
  v.preload = 'auto';
  v.readyState = 4;
  v._talkKicked = true;
  v.seeking = true;
  v._talkSeekingTo = 5;
  ensureTalkLive(v, 5, true);
  assert.equal(v.seeks, 0);
});

test('a unit page that calls load() every frame is stopped after the first', () => {
  const v = fakeVideo(0);
  guardTalkLiveLoad(v);
  for (let i = 0; i < 60; i++) {
    if (v.preload === 'none') v.preload = 'auto';
    if (v.readyState === 0) v.load();
    try { v.currentTime = 1.16; } catch { /* not ready */ }
  }
  assert.equal(v.loads, 1, 'already-ingested pages must not be able to load() every frame');
  assert.equal(v.seeks, 60, 'unguarded currentTime still assigns; the film host drops no-op seeks');
});

test('ensureTalkLive plus a page-level load() loop still loads once', () => {
  const v = fakeVideo(0);
  for (let i = 0; i < 60; i++) {
    ensureTalkLive(v, 1.16, false);
    v.load();
  }
  assert.equal(v.loads, 1);
});

test('talkTimeOf prefers the page filmTime over a stale first-kick _talkWant', () => {
  const v = fakeVideo(1.001);
  v._talkWant = 1.001;
  assert.equal(talkTimeOf(v, { CONFIG: { filmTime: 4.8 } }), 4.8);
  assert.equal(talkTimeOf(v, { CONFIG: {} }), 1.001);
  const bare = fakeVideo(2.5);
  assert.equal(talkTimeOf(bare, {}), 2.5);
});
