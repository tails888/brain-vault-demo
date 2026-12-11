import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, emit, on, type Agent, type FileTextStatus } from '../api';
import { disablePush } from '../push';
import { bytes, niceDay, plural, timeAgo } from '../format';
import { Icon, type IconName } from '../icons';
import { installPrompt } from '../install';
import { mirrorInfo } from '../mirror';
import { syncMirror } from '../offline';
import { Link, notePath } from '../router';
import { Top, useData, useOnline, useToast } from '../ui';
import { addPasskey, passkeyName, passkeysWork } from '../passkey';
import { fileName, uploadForImport } from '../upload';

type Tone = 'blue' | 'pink' | 'violet' | 'green' | 'amber' | 'cyan' | 'neutral' | 'red';

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="sg-section">
      <h2 className="sg-heading">{title}</h2>
      <div className="sg-card">{children}</div>
    </section>
  );
}

function Row({
  icon,
  tone = 'neutral',
  title,
  sub,
  right,
}: {
  icon: IconName;
  tone?: Tone;
  title: string;
  sub?: string;
  right?: ReactNode;
}) {
  return (
    <div className="sg-row">
      <span className={`sg-ic sg-ic-${tone}`}>
        <Icon name={icon} size={18} />
      </span>
      <span className="sg-text">
        <span className="sg-title">{title}</span>
        {sub && <span className="sg-sub">{sub}</span>}
      </span>
      {right && <span className="sg-right">{right}</span>}
    </div>
  );
}

function ExpandRow({
  icon,
  tone = 'neutral',
  title,
  sub,
  badge,
  children,
}: {
  icon: IconName;
  tone?: Tone;
  title: string;
  sub?: string;
  badge?: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="sg-details">
      <summary className="sg-row sg-summary">
        <span className={`sg-ic sg-ic-${tone}`}>
          <Icon name={icon} size={18} />
        </span>
        <span className="sg-text">
          <span className="sg-title">{title}</span>
          {sub && <span className="sg-sub">{sub}</span>}
        </span>
        <span className="sg-right">
          {badge}
          <Icon name="down" size={16} className="sg-chev" />
        </span>
      </summary>
      <div className="sg-panel">{children}</div>
    </details>
  );
}

function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const toast = useToast();
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast('Copied');
        } catch {
          toast('Copying is blocked here. Select and copy manually.', { tone: 'error' });
        }
      }}
    >
      {label}
    </button>
  );
}

/* ---------- saved articles ---------- */

function ArticleRow({ on: initial }: { on: boolean }) {
  const toast = useToast();
  const [auto, setAuto] = useState(initial);

  useEffect(() => setAuto(initial), [initial]);

  const change = async (next: boolean) => {
    setAuto(next);
    try {
      await api.setArticlesAuto(next);
    } catch (err) {
      setAuto(!next);
      toast(err instanceof Error ? err.message : 'Could not save setting.', { tone: 'error' });
    }
  };

  return (
    <Row
      icon="globe"
      tone="blue"
      title="Save article text"
      sub="Copy full web pages on save"
      right={
        <label className="sg-switch" aria-label="Save article text automatically">
          <input type="checkbox" checked={auto} onChange={(e) => change(e.target.checked)} />
        </label>
      }
    />
  );
}

/* ---------- AI agents ---------- */

function agentLine(a: Agent) {
  const mode = a.write ? 'Read & write' : 'Read only';
  const used = a.lastUsed ? timeAgo(a.lastUsed).toLowerCase() : 'never used';
  return `${mode} · ${used}`;
}

function AgentsRow() {
  const toast = useToast();
  const list = useData(() => api.agents());
  const agents = list.data || [];
  const [write, setWrite] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const address = `${window.location.origin}/mcp`;
  const codeCommand = `claude mcp add --scope user --transport http brain-vault ${address}`;
  const keyCommand = fresh ? `${codeCommand} --header "Authorization: Bearer ${fresh}"` : '';
  const keyText = fresh || 'bva_…';
  const filesCommand = `curl -H "Authorization: Bearer ${keyText}" ${window.location.origin}/api/agent/files`;
  const sendCommand = `curl -H "Authorization: Bearer ${keyText}" -F "file=@video.mp4" ${window.location.origin}/api/agent/files`;

  const create = async () => {
    try {
      const made = await api.createAgentKey(write ? 'Agent key (can write)' : 'Agent key', write);
      setFresh(made.key);
      list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not create key.', { tone: 'error' });
    }
  };

  const flip = async (a: Agent) => {
    try {
      await api.setAgentWrite(a.id, !a.write);
      list.reload();
      toast(a.write ? `${a.label}: read only` : `${a.label}: read & write`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update agent.', { tone: 'error' });
    }
  };

  const remove = async (a: Agent) => {
    try {
      await api.removeAgent(a.id);
      list.reload();
      toast(`${a.label} disconnected`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not disconnect.', { tone: 'error' });
    }
  };

  const removeAll = async () => {
    if (!sure) {
      setSure(true);
      return;
    }
    setSure(false);
    try {
      const { removed } = await api.disconnectAllAgents();
      setFresh(null);
      list.reload();
      toast(removed ? `${plural(removed, 'agent')} disconnected` : 'No agents connected');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not disconnect agents.', { tone: 'error' });
    }
  };

  return (
    <ExpandRow
      icon="spark"
      tone="violet"
      title="AI Agents"
      sub="Claude, ChatGPT, MCP"
      badge={
        agents.length > 0 ? (
          <span className="sg-pill sg-pill-ok">{agents.length} active</span>
        ) : (
          <span className="sg-pill">MCP</span>
        )
      }
    >
      <div className="sg-code-bar">
        <code>{address}</code>
        <CopyButton text={address} label="Copy" />
      </div>

      {agents.length > 0 && (
        <ul className="sg-list">
          {agents.map((a) => (
            <li key={a.id}>
              <span>
                <strong>{a.label}</strong>
                <small>{agentLine(a)}</small>
              </span>
              <span className="sg-list-actions">
                <button type="button" className="link-btn" onClick={() => flip(a)}>
                  {a.write ? 'Read only' : 'Allow write'}
                </button>
                <button type="button" className="link-btn danger" onClick={() => remove(a)}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="sg-sub-accordions">
        <details className="details">
          <summary>Claude</summary>
          <ol className="steps">
            <li>Settings → Connectors → Add custom connector.</li>
            <li>Name: “Brain Vault”, paste MCP URL, click Connect → Allow.</li>
          </ol>
        </details>
        <details className="details">
          <summary>ChatGPT</summary>
          <ol className="steps">
            <li>Settings → Apps → Advanced → enable Developer mode.</li>
            <li>Create app “Brain Vault” with MCP URL + OAuth → Allow.</li>
          </ol>
        </details>
        <details className="details">
          <summary>Claude Code</summary>
          <div className="sg-code-bar">
            <code>{codeCommand}</code>
            <CopyButton text={codeCommand} label="Copy" />
          </div>
          <p className="muted sg-mini">Then run /mcp → brain-vault → Authenticate.</p>
        </details>
        <details className="details">
          <summary>API Key &amp; curl</summary>
          <div className="sg-inline-row">
            <label className="toggle">
              <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} />
              <span>Allow writing</span>
            </label>
            <button type="button" className="btn btn-small" onClick={create}>
              Create key
            </button>
          </div>
          {fresh && (
            <div className="sg-code-stack">
              <div className="sg-code-bar">
                <code>{fresh}</code>
                <CopyButton text={fresh} label="Copy key" />
              </div>
              <div className="sg-code-bar">
                <code>{keyCommand}</code>
                <CopyButton text={keyCommand} label="Copy CLI" />
              </div>
            </div>
          )}
          <div className="sg-code-stack">
            <div className="sg-code-bar">
              <code>{filesCommand}</code>
              <CopyButton text={filesCommand} label="List" />
            </div>
            <div className="sg-code-bar">
              <code>{sendCommand}</code>
              <CopyButton text={sendCommand} label="Upload" />
            </div>
          </div>
        </details>
      </div>

      {agents.length > 0 && (
        <div className="sg-panel-foot">
          <button type="button" className="btn btn-small btn-danger" onClick={removeAll} onBlur={() => setSure(false)}>
            {sure ? `Disconnect all ${agents.length}?` : 'Disconnect all'}
          </button>
        </div>
      )}
    </ExpandRow>
  );
}

/* ---------- OCR & Speech ---------- */

function clockText(seconds: number) {
  const m = Math.floor(seconds / 60);
  return `${m}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

function speechBadge(sp: FileTextStatus['speech']) {
  if (sp.available === false) return 'Unavailable';
  if (!sp.on) return 'Off';
  if (sp.listening) return sp.modelReady ? `Listening ${clockText(sp.listening.seconds)}` : 'Downloading…';
  if (sp.written) return `${sp.written} transcribed`;
  return 'On';
}

function FileTextRow() {
  const toast = useToast();
  const status = useData(() => api.fileText());
  const [saving, setSaving] = useState(false);
  const data = status.data;

  useEffect(() => {
    if (!data?.waiting && !data?.speech?.waiting) return;
    const timer = window.setTimeout(() => status.reload(), 4000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const toggle = async (code: string) => {
    if (!data || saving) return;
    const has = data.languages.includes(code);
    if (has && data.languages.length === 1) return toast('Keep at least one language.', { tone: 'error' });
    if (!has && data.languages.length >= 3) return toast('Pick up to 3 languages.', { tone: 'error' });
    setSaving(true);
    try {
      await api.setFileTextLanguages(has ? data.languages.filter((c) => c !== code) : [...data.languages, code]);
      toast('OCR languages updated');
      status.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save.', { tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const setSpeech = async (change: { on?: boolean; language?: string }) => {
    if (!data || saving) return;
    setSaving(true);
    try {
      await api.setSpeech(change);
      toast(change.language ? 'Speech language saved' : change.on ? 'Transcription on' : 'Transcription off');
      status.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save.', { tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const retry = async () => {
    try {
      await api.retryFileText();
      status.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not retry.', { tone: 'error' });
    }
  };

  const badge = data ? `${data.withText}/${data.read} OCR` : undefined;

  return (
    <ExpandRow
      icon="mic"
      tone="pink"
      title="OCR &amp; Speech"
      sub="Read photos, PDFs &amp; voice"
      badge={badge && <span className="sg-pill">{badge}</span>}
    >
      {data && (
        <>
          <div className="sg-subhead">
            <span>Photo &amp; PDF languages (max 3)</span>
            {data.failed > 0 && (
              <button type="button" className="link-btn" onClick={retry}>
                Retry {data.failed}
              </button>
            )}
          </div>
          <div className="chips chips-wrap" role="group" aria-label="OCR languages">
            {data.choices.map((choice) => {
              const picked = data.languages.includes(choice.code);
              return (
                <button key={choice.code} type="button" className={`chip-btn${picked ? ' is-on' : ''}`} aria-pressed={picked} disabled={saving} onClick={() => toggle(choice.code)}>
                  {choice.name}
                </button>
              );
            })}
          </div>

          {data.speech && (
            <>
              <div className="sg-inline-row sg-sep">
                <label className="toggle">
                  <input type="checkbox" checked={data.speech.on} disabled={saving || data.speech.available === false} onChange={(e) => setSpeech({ on: e.target.checked })} />
                  <span>Transcribe voice &amp; video</span>
                </label>
                <span className="sg-pill">{speechBadge(data.speech)}</span>
              </div>
              {data.speech.on && data.speech.available !== false && (
                <>
                  <div className="sg-subhead">
                    <span>Primary speech language</span>
                    {data.speech.failed > 0 && (
                      <button type="button" className="link-btn" onClick={retry}>
                        Retry {data.speech.failed}
                      </button>
                    )}
                  </div>
                  <div className="chips chips-wrap" role="group" aria-label="Speech language">
                    {data.speech.choices.map((choice) => {
                      const picked = data.speech.language === choice.code;
                      return (
                        <button key={choice.code} type="button" className={`chip-btn${picked ? ' is-on' : ''}`} aria-pressed={picked} disabled={saving} onClick={() => !picked && setSpeech({ language: choice.code })}>
                          {choice.name}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
    </ExpandRow>
  );
}

/* ---------- search by meaning ---------- */

function MeaningRow() {
  const status = useData(() => api.meaning());
  const data = status.data;

  useEffect(() => {
    if (!data || !data.available || (data.read >= data.total && !data.reading)) return;
    const timer = window.setTimeout(() => status.reload(), 4000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  let badge = '…';
  let ok = false;
  if (data) {
    if (!data.available) badge = 'Unavailable';
    else if (!data.modelReady) badge = 'Loading model…';
    else if (data.read < data.total) badge = `${data.read}/${data.total}`;
    else {
      badge = `${data.total}/${data.total} indexed`;
      ok = true;
    }
  }

  return (
    <Row
      icon="search"
      tone="cyan"
      title="Semantic search"
      sub="On-server meaning &amp; similar notes"
      right={<span className={`sg-pill${ok ? ' sg-pill-ok' : ''}`}>{badge}</span>}
    />
  );
}

/* ---------- shared notes ---------- */

function SharedRow() {
  const toast = useToast();
  const list = useData(() => api.shares());
  const items = list.data ?? [];

  const stop = async (path: string) => {
    try {
      await api.stopSharing(path);
      toast('Link revoked');
      list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', { tone: 'error' });
    }
  };

  return (
    <ExpandRow
      icon="share"
      tone="blue"
      title="Shared links"
      sub="Public read-only notes"
      badge={<span className={`sg-pill${items.length > 0 ? ' sg-pill-ok' : ''}`}>{items.length}</span>}
    >
      {items.length === 0 ? (
        <p className="muted sg-mini">No notes shared. Share from any note’s menu.</p>
      ) : (
        <ul className="sg-list">
          {items.map((item) => (
            <li key={item.token}>
              <Link to={notePath(item.path)} className="sg-note-link">
                {item.title}
              </Link>
              <span className="sg-list-actions">
                <CopyButton text={`${window.location.origin}/s/${item.token}`} label="Copy" />
                <button type="button" className="link-btn danger" onClick={() => stop(item.path)}>
                  Stop
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </ExpandRow>
  );
}

/* ---------- offline copy ---------- */

function OfflineRow() {
  const toast = useToast();
  const online = useOnline();
  const [info, setInfo] = useState(mirrorInfo());
  const [busy, setBusy] = useState(false);

  useEffect(() => on('mirror', () => setInfo(mirrorInfo())), []);

  const refresh = async () => {
    setBusy(true);
    try {
      await syncMirror();
      setInfo(mirrorInfo());
      toast('Device synced');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Sync failed', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      icon="offline"
      tone="green"
      title="Offline cache"
      sub={info ? `${plural(info.count, 'note')} · ${timeAgo(info.syncedAt).toLowerCase()}` : 'Not synced yet'}
      right={
        <button type="button" className="btn btn-small" onClick={refresh} disabled={busy || !online}>
          {busy ? 'Syncing…' : 'Sync'}
        </button>
      }
    />
  );
}

/* ---------- web clipper ---------- */

function BookmarkRow() {
  const ref = useRef<HTMLAnchorElement>(null);
  const origin = window.location.origin;
  const code = `javascript:(function(){var s=String(window.getSelection?window.getSelection():'').slice(0,3000);window.open('${origin}/clip?u='+encodeURIComponent(location.href)+'&t='+encodeURIComponent(document.title)+'&s='+encodeURIComponent(s),'bv_clip','width=460,height=540')})();`;

  useEffect(() => {
    ref.current?.setAttribute('href', code);
  }, [code]);

  return (
    <ExpandRow icon="bookmark" tone="violet" title="Web clipper" sub="Drag button to bookmarks bar">
      <div className="sg-inline-row">
        <a ref={ref} className="bookmarklet" onClick={(e) => e.preventDefault()} title="Drag to bookmarks bar">
          <Icon name="bookmark" size={16} /> Save to Brain Vault
        </a>
      </div>
    </ExpandRow>
  );
}

/* ---------- install ---------- */

function InstallRow() {
  const [canPrompt, setCanPrompt] = useState(Boolean(installPrompt.event));
  const installed = window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;

  useEffect(() => installPrompt.subscribe(() => setCanPrompt(Boolean(installPrompt.event))), []);

  if (installed) {
    return <Row icon="download" tone="green" title="App installed" sub="Running as standalone app" right={<span className="sg-pill sg-pill-ok">Installed</span>} />;
  }

  if (canPrompt) {
    return (
      <Row
        icon="download"
        tone="cyan"
        title="Install app"
        sub="Add to home screen or dock"
        right={
          <button type="button" className="btn btn-small btn-primary" onClick={() => installPrompt.show()}>
            Install
          </button>
        }
      />
    );
  }

  return (
    <ExpandRow icon="download" tone="cyan" title="Install app" sub="iOS, Android &amp; Desktop">
      <ul className="sg-mini-steps">
        <li>
          <strong>iPhone / iPad:</strong> Safari → Share → Add to Home Screen
        </li>
        <li>
          <strong>Android:</strong> Browser menu → Install app
        </li>
        <li>
          <strong>Desktop:</strong> Address bar install icon or Safari → Add to Dock
        </li>
      </ul>
    </ExpandRow>
  );
}

/* ---------- backup ---------- */

function BackupRow() {
  const toast = useToast();
  const status = useData(() => api.copies());
  const data = status.data;
  const [busy, setBusy] = useState(false);

  const flip = async (on: boolean) => {
    try {
      await api.setCopies(on);
      status.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save', { tone: 'error' });
    }
  };

  const copyNow = async () => {
    setBusy(true);
    try {
      await api.copyNow();
      status.reload();
      toast('Backup created');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Backup failed', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const sub = data?.last ? `Last ${timeAgo(data.last.at).toLowerCase()} · ${plural(data.copies.length, 'copy', 'copies')}` : 'Automatic nightly snapshots';

  return (
    <ExpandRow
      icon="clock"
      tone="green"
      title="Nightly backup"
      sub={sub}
      badge={data ? <span className={`sg-pill${data.on ? ' sg-pill-ok' : ''}`}>{data.on ? bytes(data.bytes) : 'Off'}</span> : undefined}
    >
      <div className="sg-inline-row">
        <label className="toggle">
          <input type="checkbox" checked={data?.on ?? true} disabled={!data} onChange={(e) => flip(e.target.checked)} />
          <span>Auto nightly backup</span>
        </label>
        <button type="button" className="btn btn-small" onClick={copyNow} disabled={busy || !data || data.running}>
          {busy || data?.running ? 'Copying…' : 'Backup now'}
        </button>
      </div>
      {data?.error && (!data.last || data.error.at > data.last.at) && <p className="form-error">{data.error.message}</p>}
      {data && data.copies.length > 0 && (
        <ul className="sg-list">
          {data.copies.map((name) => (
            <li key={name}>
              <span>
                <strong>{niceDay(name)}</strong>
                <small>{name}</small>
              </span>
              <a className="link-btn" href={`/api/copies/${name}.zip`} download>
                Download
              </a>
            </li>
          ))}
        </ul>
      )}
    </ExpandRow>
  );
}

/* ---------- export & import ---------- */

function importedText(r: { notes: number; files: number; same: number }) {
  const parts = [r.notes && plural(r.notes, 'note'), r.files && plural(r.files, 'file')].filter(Boolean);
  if (parts.length === 0) return r.same ? 'Already in your vault' : 'Nothing to import';
  return `Imported ${parts.join(' and ')}${r.same ? ` (${r.same} skipped)` : ''}`;
}

function DataRow() {
  const toast = useToast();
  const picker = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);

  const bringIn = async (chosen: FileList | null) => {
    const files = [...(chosen || [])];
    if (picker.current) picker.current.value = '';
    if (files.length === 0) return;
    const total = { notes: 0, files: 0, same: 0 };
    try {
      for (const [i, file] of files.entries()) {
        const id = await uploadForImport(file, fileName(file), (f) => setProgress((i + f * 0.9) / files.length));
        const result = await api.importFile(id);
        total.notes += result.notes;
        total.files += result.files;
        total.same += result.same;
        setProgress((i + 1) / files.length);
      }
      toast(importedText(total));
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Import failed', { tone: 'error' });
    } finally {
      setProgress(null);
    }
  };

  return (
    <ExpandRow icon="file" tone="blue" title="Export &amp; Import" sub="ZIP vault &amp; Markdown files">
      <div className="btn-row">
        <a className="btn btn-small btn-primary" href="/api/export.zip" download>
          <Icon name="download" size={15} /> Full ZIP
        </a>
        <button type="button" className="btn btn-small" onClick={() => picker.current?.click()} disabled={progress !== null}>
          <Icon name="file" size={15} /> {progress === null ? 'Import' : 'Importing…'}
        </button>
        <input ref={picker} type="file" hidden multiple accept=".zip,.md,.markdown,.txt" onChange={(e) => bringIn(e.target.files)} />
      </div>
      {progress !== null && (
        <div className="progress memory-progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
          <span style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
    </ExpandRow>
  );
}

/* ---------- passkeys ---------- */

function PasskeysRow() {
  const toast = useToast();
  const list = useData(() => api.passkeys());
  const [adding, setAdding] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const name = passkeyName();
  const devices = list.data || [];

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    setBusy(true);
    try {
      const added = await addPasskey(password);
      if (added) {
        toast(`${name} enabled`);
        setAdding(false);
        setPassword('');
        list.reload();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not add device', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await api.removePasskey(id);
      toast('Passkey removed');
      list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not remove', { tone: 'error' });
    }
  };

  return (
    <ExpandRow
      icon="check"
      tone="green"
      title={name}
      sub="Passwordless sign-in"
      badge={devices.length > 0 ? <span className="sg-pill sg-pill-ok">{devices.length}</span> : <span className="sg-pill">Off</span>}
    >
      {devices.length > 0 && (
        <ul className="sg-list">
          {devices.map((d) => (
            <li key={d.id}>
              <span>
                <strong>{d.label}</strong>
                <small>{d.lastUsed ? `used ${timeAgo(d.lastUsed).toLowerCase()}` : `added ${timeAgo(d.created).toLowerCase()}`}</small>
              </span>
              <button type="button" className="link-btn danger" onClick={() => remove(d.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {!passkeysWork() ? (
        <p className="muted sg-mini">Not supported in this browser.</p>
      ) : adding ? (
        <form className="stack" onSubmit={add}>
          <input className="field" type="password" placeholder="Confirm password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
          <div className="btn-row">
            <button type="submit" className="btn btn-small btn-primary" disabled={busy || !password}>
              {busy ? 'Waiting…' : 'Continue'}
            </button>
            <button type="button" className="btn btn-small" disabled={busy} onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
          Add this device
        </button>
      )}
    </ExpandRow>
  );
}

/* ---------- signed-in devices ---------- */

function DevicesRow() {
  const toast = useToast();
  const list = useData(() => api.sessions());
  const devices = list.data || [];

  const end = async (id: string) => {
    try {
      await api.endSession(id);
      toast('Signed out');
      list.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', { tone: 'error' });
    }
  };

  if (devices.length === 0) return null;
  return (
    <ExpandRow icon="globe" tone="neutral" title="Signed-in devices" sub="Active sessions" badge={<span className="sg-pill">{devices.length}</span>}>
      <ul className="sg-list">
        {devices.map((d) => (
          <li key={d.id}>
            <span>
              <strong>
                {d.device}
                {d.current ? ' (this)' : ''}
              </strong>
              <small>{d.current ? 'active now' : `seen ${timeAgo(d.seen).toLowerCase()}`}</small>
            </span>
            {!d.current && (
              <button type="button" className="link-btn danger" onClick={() => end(d.id)}>
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
    </ExpandRow>
  );
}

/* ---------- password ---------- */

function PasswordRow() {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      toast('Password updated');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not change password', { tone: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ExpandRow icon="settings" tone="neutral" title="Password" sub="Change vault password">
      <form onSubmit={submit} className="stack">
        <input className="field" type="password" placeholder="Current password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        <input className="field" type="password" placeholder="New password (8+ chars)" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <div>
          <button type="submit" className="btn btn-small btn-primary" disabled={busy || !current || next.length < 8}>
            Update password
          </button>
        </div>
      </form>
    </ExpandRow>
  );
}

/* ---------- legacy phone shortcut keys ---------- */

function PhoneKeysRow() {
  const toast = useToast();
  const tokens = useData(() => api.tokens());
  const keys = tokens.data || [];

  const remove = async (id: string) => {
    try {
      await api.deleteToken(id);
      tokens.reload();
      toast('Key removed');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed', { tone: 'error' });
    }
  };

  if (keys.length === 0) return null;
  return (
    <ExpandRow icon="link" tone="neutral" title="Shortcut keys" sub="Legacy iOS keys" badge={<span className="sg-pill">{keys.length}</span>}>
      <ul className="sg-list">
        {keys.map((t) => (
          <li key={t.id}>
            <span>
              <strong>{t.label}</strong>
              <small>{t.lastUsed ? timeAgo(t.lastUsed).toLowerCase() : 'unused'}</small>
            </span>
            <button type="button" className="link-btn danger" onClick={() => remove(t.id)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
    </ExpandRow>
  );
}

export function Settings() {
  const stats = useData(() => api.stats());

  const signOut = async () => {
    try {
      await disablePush().catch(() => {});
      await api.logout();
    } finally {
      emit('signed-out');
    }
  };

  return (
    <div className="page settings">
      <Top back title="Settings" />

      {stats.data && (
        <div className="sg-stats">
          <div className="sg-stat">
            <Icon name="notes" size={18} />
            <strong>{stats.data.notes}</strong>
            <span>Notes</span>
          </div>
          <div className="sg-stat">
            <Icon name="file" size={18} />
            <strong>{stats.data.files}</strong>
            <span>Files</span>
          </div>
          <div className="sg-stat">
            <Icon name="folder" size={18} />
            <strong>{bytes(stats.data.bytes)}</strong>
            <span>Storage</span>
          </div>
        </div>
      )}

      <Group title="Intelligence">
        <AgentsRow />
        <FileTextRow />
        <MeaningRow />
        <ArticleRow on={stats.data?.articlesAuto ?? true} />
      </Group>

      <Group title="Apps &amp; Sync">
        <SharedRow />
        <OfflineRow />
        <BookmarkRow />
        <InstallRow />
      </Group>

      <Group title="Data">
        <BackupRow />
        <DataRow />
      </Group>

      <Group title="Account">
        <PasskeysRow />
        <DevicesRow />
        <PasswordRow />
        <PhoneKeysRow />
        <button type="button" className="sg-row sg-row-btn" onClick={signOut}>
          <span className="sg-ic sg-ic-red">
            <Icon name="logout" size={18} />
          </span>
          <span className="sg-text">
            <span className="sg-title sg-danger">Sign out</span>
          </span>
        </button>
      </Group>

      {stats.data && <p className="muted about">Brain Vault {stats.data.version}</p>}
    </div>
  );
}
