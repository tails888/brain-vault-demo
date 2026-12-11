import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon, type IconName } from '../icons';
import { navigate, useLocation } from '../router';
import { useData, useModal } from '../ui';

export const MEDIA_TYPES = ['media', 'image', 'audio', 'video', 'file'];

/** The menu under the name at the top: the views and the rest. */
export function Views({ onClose }: { onClose: () => void }) {
  useModal(onClose);
  const { pathname, query } = useLocation();
  const [counts, setCounts] = useState<{ all?: number; media?: number; tasks?: number; links?: number }>({});
  const folders = useData(() => api.folders());

  useEffect(() => {
    const keep = (key: keyof typeof counts) => (n: number) => setCounts((c) => ({ ...c, [key]: n }));
    api.notes({ limit: 1 }).then((r) => keep('all')(r.total)).catch(() => {});
    api.notes({ type: 'media', limit: 1 }).then((r) => keep('media')(r.total)).catch(() => {});
    api.notes({ type: 'link', limit: 1 }).then((r) => keep('links')(r.total)).catch(() => {});
    api
      .tasks()
      .then((groups) => keep('tasks')(groups.reduce((sum, g) => sum + g.tasks.filter((t) => !t.done).length, 0)))
      .catch(() => {});
  }, []);

  const go = (to: string) => {
    onClose();
    navigate(to);
  };

  const listing = pathname === '/' || pathname === '/notes';
  const type = query.get('type') ?? '';
  const filtered = Boolean(query.get('folder') || query.get('tag') || type);
  const views: { to: string; icon: IconName; label: string; count?: number; on: boolean }[] = [
    { to: '/', icon: 'notes', label: 'Notes', count: counts.all, on: listing && !filtered },
    { to: '/today', icon: 'today', label: 'Today', on: false },
    { to: '/tasks', icon: 'tasks', label: 'Tasks', count: counts.tasks, on: pathname === '/tasks' },
    { to: '/notes?type=media', icon: 'media', label: 'Media', count: counts.media, on: listing && MEDIA_TYPES.includes(type) },
    { to: '/notes?type=link', icon: 'link', label: 'Links', count: counts.links, on: listing && type === 'link' },
    { to: '/folders', icon: 'folder', label: 'Folders', count: folders.data?.length, on: pathname === '/folders' },
  ];

  return (
    <div className="views-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <nav className="views" aria-label="Views" role="dialog" aria-modal="true">
        {views.map((t) => (
          <button key={t.to} type="button" className={`views-row${t.on ? ' is-on' : ''}`} aria-current={t.on ? 'page' : undefined} onClick={() => go(t.to)}>
            <Icon name={t.icon} size={18} />
            <span>{t.label}</span>
            <b>{t.count ?? ''}</b>
          </button>
        ))}

        <div className="views-more">
          <button type="button" aria-label="Graph" title="Graph" onClick={() => go('/graph')}>
            <Icon name="graph" size={19} />
          </button>
          <button type="button" aria-label="Trash" title="Trash" onClick={() => go('/trash')}>
            <Icon name="trash" size={19} />
          </button>
          <button type="button" aria-label="Settings" title="Settings" onClick={() => go('/settings')}>
            <Icon name="settings" size={19} />
          </button>
        </div>
      </nav>
    </div>
  );
}
