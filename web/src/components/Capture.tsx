import { useCallback, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type CSSProperties } from 'react';
import { ApiError, api, kindOf, type MediaKind } from '../api';
import { duration } from '../format';
import { Icon } from '../icons';
import { setBusy } from '../busy';
import { queueCapture } from '../offline';
import { clearStaged, dropStaged, keepStaged, loadStaged, type StagedFile } from '../staged';
import { useToast } from '../ui';
import { uploadFile } from '../upload';

interface Staged extends StagedFile {
  preview: string | null;
}

const DRAFT_KEY = 'bv.capture-draft';
/** The id of the note being written, kept until it is saved: a note sent twice is then saved once. */
const NOTE_ID_KEY = 'bv.capture-id';

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
function noteId() {
  let id = localStorage.getItem(NOTE_ID_KEY);
  if (!id) {
    id = `c-${newId()}`;
    localStorage.setItem(NOTE_ID_KEY, id);
  }
  return id;
}
const withPreview = (file: StagedFile): Staged => ({ ...file, preview: file.kind === 'image' ? URL.createObjectURL(file.blob) : null });

const RECORD_TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];

function recordingExtension(mime: string) {
  if (mime.includes('mp4')) return '.m4a';
  if (mime.includes('webm')) return '.weba';
  if (mime.includes('ogg')) return '.ogg';
  return '.m4a';
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

const LEVELS = Array.from({ length: 22 }, (_, i) => ({ '--d': `${(0.55 + ((i * 7) % 5) * 0.12).toFixed(2)}s`, '--o': `${(-i * 0.11).toFixed(2)}s` }));

/**
 * The bar with the glowing ring: a thought, photos, voice, video and files in one place.
 * What is typed is also handed to `onText`, so the screen can search with it while you write.
 */
export function Capture({ autoFocus, folder, tags, onSaved, onText }: { autoFocus?: boolean; folder?: string; tags?: string[]; onSaved?: (path: string) => void; onText?: (text: string) => void }) {
  const toast = useToast();
  const [text, setText] = useState(() => localStorage.getItem(DRAFT_KEY) || '');
  const [staged, setStaged] = useState<Staged[]>([]);
  const [saving, setSaving] = useState(false);
  const [bump, setBump] = useState(false);
  const [progress, setProgress] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);

  const textRef = useRef<HTMLTextAreaElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const tick = useRef<number>(0);

  // Grow the box with the text.
  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text, recording]);

  useEffect(() => {
    if (text) localStorage.setItem(DRAFT_KEY, text);
    else localStorage.removeItem(DRAFT_KEY);
    onText?.(text);
  }, [text, onText]);

  useEffect(() => {
    if (autoFocus) textRef.current?.focus();
  }, [autoFocus]);

  // Photos and recordings added earlier and not saved yet are still here.
  useEffect(() => {
    let live = true;
    loadStaged().then((kept) => {
      if (!live || !kept.length) return;
      setStaged((list) => [...list, ...kept.filter((k) => !list.some((s) => s.id === k.id)).map(withPreview)]);
    });
    return () => {
      live = false;
    };
  }, []);

  const addFiles = useCallback((files: Iterable<Blob>, fallbackName?: string) => {
    const added: Staged[] = [];
    let n = 0;
    for (const blob of files) {
      const name = (blob as File).name || fallbackName || `Pasted ${stamp()}.png`;
      const kind = blob.type.startsWith('image/') ? 'image' : blob.type.startsWith('audio/') ? 'audio' : blob.type.startsWith('video/') ? 'video' : kindOf(name);
      const file: StagedFile = { id: newId(), blob, name, kind, created: Date.now() + n++ };
      keepStaged(file); // kept on the device too, even if this screen is left before saving (a recording stopped by leaving)
      added.push(withPreview(file));
    }
    if (added.length) setStaged((list) => [...list, ...added]);
  }, []);

  const removeStaged = (id: string) => {
    dropStaged(id);
    setStaged((list) => {
      const item = list.find((s) => s.id === id);
      if (item?.preview) URL.revokeObjectURL(item.preview);
      return list.filter((s) => s.id !== id);
    });
  };

  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) addFiles(Array.from(event.target.files));
    event.target.value = '';
  };

  const onPaste = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData.files);
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  };

  // Drop photos or files anywhere on the screen.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: globalThis.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const enter = (e: globalThis.DragEvent) => {
      if (!hasFiles(e)) return;
      depth += 1;
      setDragging(true);
    };
    const leave = (e: globalThis.DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const over = (e: globalThis.DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: globalThis.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      if (e.dataTransfer?.files.length) addFiles(Array.from(e.dataTransfer.files));
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [addFiles]);

  /* ---------- voice ---------- */

  const startRecording = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('This browser cannot record sound. Add a recording with the camera button instead.', { tone: 'error' });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      toast('The microphone is blocked. Allow microphone access for this site, then try again.', { tone: 'error' });
      return;
    }
    const type = RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      window.clearInterval(tick.current);
      setRecording(false);
      const mime = rec.mimeType || type || 'audio/mp4';
      const blob = new Blob(chunks, { type: mime.split(';')[0] });
      if (blob.size > 0) addFiles([blob], `Voice note ${stamp()}${recordingExtension(mime)}`);
    };
    recorder.current = rec;
    rec.start(1000);
    setSeconds(0);
    setRecording(true);
    const began = Date.now();
    tick.current = window.setInterval(() => setSeconds((Date.now() - began) / 1000), 500);
  };

  const stopRecording = () => recorder.current?.state === 'recording' && recorder.current.stop();

  useEffect(
    () => () => {
      window.clearInterval(tick.current);
      if (recorder.current?.state === 'recording') recorder.current.stop();
    },
    [],
  );

  /* ---------- save ---------- */

  // Words, photos or a recording here would be lost by a reload: a new version of the app waits for them.
  useEffect(() => {
    setBusy('capture', Boolean(text.trim()) || staged.length > 0 || recording || saving);
  }, [text, staged.length, recording, saving]);
  useEffect(() => () => setBusy('capture', false), []);

  const clear = () => {
    staged.forEach((s) => s.preview && URL.revokeObjectURL(s.preview));
    setStaged([]);
    clearStaged();
    localStorage.removeItem(NOTE_ID_KEY);
    setText('');
    setProgress(0);
  };

  const save = async () => {
    if (saving) return;
    if (recording) {
      toast('Stop the recording first, then save.');
      return;
    }
    const body = text.trim();
    if (!body && staged.length === 0) {
      textRef.current?.focus();
      return;
    }
    setSaving(true);
    setProgress(0);
    const total = staged.reduce((sum, s) => sum + s.blob.size, 0) || 1;
    const clientId = noteId();
    const sent: Record<number, string> = {};
    try {
      const attachments: string[] = [];
      let done = 0;
      for (const [i, item] of staged.entries()) {
        // A file sent on an earlier try is not sent again.
        const path = item.uploaded || (await uploadFile(item.blob, item.name, (f) => setProgress((done + f * item.blob.size) / total))).path;
        if (!item.uploaded) {
          item.uploaded = path;
          keepStaged({ id: item.id, blob: item.blob, name: item.name, kind: item.kind, created: item.created, uploaded: path });
        }
        sent[i] = path;
        done += item.blob.size;
        attachments.push(path);
      }
      const { note } = await api.capture({ text: body, attachments, folder, tags, clientId });
      clear();
      setBump(true);
      window.setTimeout(() => setBump(false), 600);
      onSaved?.(note.path);
    } catch (err) {
      if (err instanceof ApiError && err.offline) {
        try {
          // The same id goes with it: if the vault got the note after all, sending it again adds nothing.
          await queueCapture({ id: clientId, sent, text: body, tags: tags ?? [], folder: folder || undefined, files: staged.map((s) => ({ name: s.name, type: s.blob.type, blob: s.blob })) });
          clear();
          toast('Saved on this device. It uploads when you are back online.');
        } catch {
          toast('No connection, and this device could not keep a copy. Please try again in a moment.', { tone: 'error' });
        }
      } else {
        toast(err instanceof Error ? err.message : 'That did not save. Please try again.', { tone: 'error' });
      }
    } finally {
      setSaving(false);
    }
  };

  const hasContent = Boolean(text.trim()) || staged.length > 0;

  return (
    <>
      <section className={`hb${recording ? ' is-rec' : ''}${bump ? ' is-saved' : ''}${staged.length ? ' has-files' : ''}`} aria-label="New note">
        <div className="hb-row">
          {!recording && (
            <button type="button" className="hb-b" aria-label="Add a photo, video or file" onClick={() => pickRef.current?.click()} disabled={saving}>
              <Icon name="plus" size={22} />
            </button>
          )}
          {recording ? (
            <p className="hb-rec" role="timer" aria-label="Recording">
              <span className="hb-time">{duration(seconds)}</span>
              <span className="hb-lv" aria-hidden="true">
                {LEVELS.map((style, i) => (
                  <i key={i} style={style as CSSProperties} />
                ))}
              </span>
            </p>
          ) : (
            <textarea
              ref={textRef}
              className="hb-text"
              value={text}
              rows={1}
              placeholder="Find or add"
              aria-label="Find or add a note"
              onChange={(e) => setText(e.target.value)}
              onPaste={onPaste}
              onKeyDown={(e) => {
                const desk = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (desk && !e.shiftKey && !e.nativeEvent.isComposing))) {
                  e.preventDefault();
                  save();
                }
              }}
            />
          )}
          {recording ? (
            <button type="button" className="hb-go hb-stop" aria-label="Stop recording" onClick={stopRecording}>
              <Icon name="stop" size={16} />
            </button>
          ) : hasContent ? (
            <button type="button" className={`hb-go${saving ? ' is-busy' : ''}`} onClick={save} disabled={saving} aria-label={saving ? 'Saving' : 'Save'}>
              <Icon name="up" size={20} strokeWidth={2.4} />
            </button>
          ) : (
            <button type="button" className="hb-go" aria-label="Record a voice note" onClick={startRecording}>
              <Icon name="wave" size={20} strokeWidth={2.2} />
            </button>
          )}
        </div>

        {staged.length > 0 && (
          <ul className="staged">
            {staged.map((item) => (
              <li key={item.id} className="staged-item" title={item.name}>
                {item.preview ? (
                  <img src={item.preview} alt={item.name} />
                ) : (
                  <span className="staged-icon">
                    <Icon name={item.kind === 'audio' ? 'mic' : item.kind === 'video' ? 'video' : 'file'} size={20} />
                    <small>{item.name.split('.').pop()?.slice(0, 4)}</small>
                  </span>
                )}
                <button type="button" className="staged-x" aria-label={`Remove ${item.name}`} onClick={() => removeStaged(item.id)} disabled={saving}>
                  <Icon name="x" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}

        {saving && staged.length > 0 && (
          <div className="progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        )}
      </section>

      <input ref={pickRef} type="file" multiple hidden onChange={onPick} />
      {dragging && <div className="drop">Drop to add</div>}
    </>
  );
}
