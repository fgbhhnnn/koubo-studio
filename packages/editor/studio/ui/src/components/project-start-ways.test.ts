import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasKouboStart, projectStartCardIds, projectStartMenuIds, type ProjectStartWays } from './project-start-ways.ts';

const base = (): ProjectStartWays => ({
  busy: false,
  onNew: () => {},
  onFolder: () => {},
  onGitHub: () => {},
});

test('the embedded projects home shows 口播 first on empty-state cards and in the New menu when the ingest wizard is wired', () => {
  const ways = { ...base(), onKouboIngest: () => {} };
  assert.equal(hasKouboStart(ways), true);
  assert.deepEqual(projectStartCardIds(ways), ['koubo', 'new', 'folder', 'github', 'example']);
  assert.deepEqual(projectStartMenuIds(ways), ['koubo', 'folder', 'github', 'example']);
});

test('browser Studio hides 口播 from the empty-state cards and the New menu when no ingest wizard is provided', () => {
  const ways = base();
  assert.equal(hasKouboStart(ways), false);
  assert.deepEqual(projectStartCardIds(ways), ['new', 'folder', 'github', 'example']);
  assert.deepEqual(projectStartMenuIds(ways), ['folder', 'github', 'example']);
});
