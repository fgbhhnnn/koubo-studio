/**
 * The ways to start a project on the projects home (empty-state cards and the New menu).
 * 口播 is first when the desktop ingest wizard is available; the browser Studio omits it.
 */
export interface ProjectStartWays {
  busy: boolean;
  onNew: () => void;
  onFolder: () => void;
  onGitHub: () => void;
  /** Desktop 口播 wizard. Omitted in the browser Studio, where `studioHost.koubo` is absent. */
  onKouboIngest?: () => void;
}

export type ProjectStartId = 'koubo' | 'new' | 'folder' | 'github' | 'example';

export function hasKouboStart(ways: Pick<ProjectStartWays, 'onKouboIngest'>): boolean {
  return typeof ways.onKouboIngest === 'function';
}

/** Empty-state cards: 口播 first and emphasized when the ingest wizard is wired. */
export function projectStartCardIds(ways: Pick<ProjectStartWays, 'onKouboIngest'>): ProjectStartId[] {
  const ids: ProjectStartId[] = [];
  if (hasKouboStart(ways)) ids.push('koubo');
  ids.push('new', 'folder', 'github', 'example');
  return ids;
}

/**
 * Chevron-menu ids next to 「新建项目」. 口播 is also a dedicated bar button, and remains
 * the first menu item so it is discoverable both ways.
 */
export function projectStartMenuIds(ways: Pick<ProjectStartWays, 'onKouboIngest'>): ProjectStartId[] {
  const ids: ProjectStartId[] = [];
  if (hasKouboStart(ways)) ids.push('koubo');
  ids.push('folder', 'github', 'example');
  return ids;
}
