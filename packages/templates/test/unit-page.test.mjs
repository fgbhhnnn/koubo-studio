import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderUnitPage } from '../index.mjs';

function samplePage() {
  return renderUnitPage({
    clip: { id: 'unit-01', duration: 8, at: 0, sourceEnd: 8, clock: { segments: [] } },
    talkRel: '../assets/talking-clean.mp4',
    boundScript: 'function renderAt() {}',
  });
}

test('a unit page does not create a talk-live decoder until that page is framed', () => {
  const html = samplePage();
  /* still starts at none so merely parsing the page does not fetch the talk file */
  assert.match(html, /v\.preload = 'none'/);
  assert.match(html, /function syncTalk/);
  /* the <video> itself is created inside syncTalk, which runs from frame() */
  assert.match(html, /frame\(t\) \{[\s\S]*syncTalk\(filmT\)/);
  assert.doesNotMatch(html, /<video[^>]*talk-live/);
});

test('framing a unit page loads the talk file and waits for a decoded frame', () => {
  const html = samplePage();
  assert.match(html, /v\.preload = 'auto'/);
  assert.match(html, /v\.load\(\)/);
  assert.match(html, /loadedmetadata/);
  assert.match(html, /_talkKicked/);
  assert.match(html, /ensureTalkLive\(v,/);
  assert.match(html, /function talkWait/);
  assert.match(html, /_talkWant/);
  /* frame() must wait for the talk picture, not only still images */
  assert.match(html, /const talk = talkWait\(\)/);
  assert.match(html, /return Promise\.all\(\[imgs, talk\]\)|return talk/);
});
