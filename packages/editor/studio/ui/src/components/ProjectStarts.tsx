/**
 * The ways to start a film, in the projects' page (the desktop sidebar's, components/SidePage):
 *
 *   `NewProjectButton`  the page's main buttons, at its head's right: a dedicated 口播 button when the desktop
 *                       ingest wizard is available, then New (its words make a blank film at once; the chevron
 *                       beside them opens the other ways, with 口播 first when available).
 *   `ProjectStarts`     while there is no project yet, in place of the list: the same ways (口播 first when
 *                       available, then an empty project, a folder, a repository, an example), each a card to press.
 */
import * as React from 'react';
import { ArrowUpRight, ChevronDown, Clapperboard, FolderOpen, Github, Mic, Plus, SquarePlus } from 'lucide-react';
import { useT } from '@/i18n';
import { openPlugins } from '@/lib/plugins-window';
import { ContextMenu, type ContextMenuEntry } from './ContextMenu';
import { hasKouboStart, projectStartCardIds, projectStartMenuIds, type ProjectStartId, type ProjectStartWays } from './project-start-ways';
import styles from './ProjectStarts.module.css';

export type { ProjectStartWays } from './project-start-ways';

/** The example films, in the Community (where each has its page: watched, copied into a project, pointed at). */
export const openExampleFilms = () => openPlugins({ line: 'examples' });

export function NewProjectButton({ busy, onNew, onFolder, onGitHub, onKouboIngest }: ProjectStartWays) {
  const t = useT();
  const more = React.useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = React.useState<{ x: number; y: number } | null>(null);
  const icon = { size: 16, strokeWidth: 1.6 } as const;
  const menuItem = (id: ProjectStartId): ContextMenuEntry | ContextMenuEntry[] => {
    if (id === 'koubo') return { id, label: t('koubo.startCard'), icon: <Mic {...icon} />, onSelect: onKouboIngest! };
    if (id === 'folder') return { id, label: t('projects.openFolderShort'), icon: <FolderOpen {...icon} />, onSelect: onFolder };
    if (id === 'github') return { id, label: t('projects.githubShort'), icon: <Github {...icon} />, onSelect: onGitHub };
    return [
      { id: 'sep-example', separator: true },
      { id: 'example', label: t('desktopNavigation.startExample'), icon: <ArrowUpRight {...icon} />, onSelect: openExampleFilms },
    ];
  };
  const items: ContextMenuEntry[] = projectStartMenuIds({ onKouboIngest }).flatMap(menuItem);
  return <>
    {onKouboIngest ? (
      <button type="button" className="side-page-primary" disabled={busy} data-start="koubo" title={t('koubo.startNote')} onClick={onKouboIngest}>
        <Mic size={15} strokeWidth={2.2} aria-hidden />{t('koubo.startCard')}
      </button>
    ) : null}
    <span className="side-page-split" data-projects-new="">
      <button type="button" disabled={busy} data-start="new" onClick={onNew}><Plus size={14} strokeWidth={2.2} aria-hidden />{t('projects.newProject')}</button>
      <button ref={more} type="button" aria-haspopup="menu" aria-expanded={Boolean(menu)} aria-label={t('desktopNavigation.startTitle')} title={t('desktopNavigation.startTitle')}
        onClick={event => { const box = event.currentTarget.getBoundingClientRect(); setMenu(menu ? null : { x: box.right, y: box.bottom + 6 }); }}>
        <ChevronDown size={14} strokeWidth={2} aria-hidden />
      </button>
    </span>
    {menu ? <ContextMenu x={menu.x} y={menu.y} align="end" trigger={more} items={items} onClose={() => setMenu(null)} /> : null}
  </>;
}

export function ProjectStarts({ busy, onNew, onFolder, onGitHub, onKouboIngest }: ProjectStartWays) {
  const t = useT();
  const mark = { size: 22, strokeWidth: 1.5, 'aria-hidden': true } as const;
  const way = (id: string, icon: React.ReactNode, label: string, run: () => void, extra?: { making?: boolean; featured?: boolean; note?: string }) => (
    <button key={id} type="button" className={`${styles.way}${extra?.featured ? ' ' + styles.wayFeatured : ''}`} data-start={id} disabled={extra?.making && busy} onClick={run} title={extra?.note}>
      <span className={styles.mark}>{icon}</span>
      <span className={styles.label}>{label}</span>
    </button>
  );
  const cards: Record<ProjectStartId, React.ReactNode> = {
    koubo: way('koubo', <Mic {...mark} />, t('koubo.startCard'), () => onKouboIngest?.(), { featured: true, note: t('koubo.startNote') }),
    new: way('new', <SquarePlus {...mark} />, t('desktopNavigation.startBlank'), onNew, { making: true }),
    folder: way('folder', <FolderOpen {...mark} />, t('projects.openFolderShort'), onFolder),
    github: way('github', <Github {...mark} />, t('projects.githubShort'), onGitHub),
    example: way('example', <Clapperboard {...mark} />, t('desktopNavigation.startExample'), openExampleFilms),
  };
  return (
    <section className={styles.starts} aria-label={t('desktopNavigation.startTitle')} data-project-starts="">
      <h2>{t('projectBrowser.empty')}</h2>
      <div className={styles.row} {...(hasKouboStart({ onKouboIngest }) ? { 'data-with-koubo': '' } : {})}>
        {projectStartCardIds({ onKouboIngest }).map((id) => cards[id])}
      </div>
    </section>
  );
}
