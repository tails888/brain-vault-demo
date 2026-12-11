import type { MediaKind } from './api';
import { STAGED, tx } from './db';

/**
 * Photos, recordings and files added to the bar wait on this device until the note is saved. Kept in the
 * device's own database, they are still there after leaving Home, a tap on a notification or an app update.
 */
export interface StagedFile {
  id: string;
  blob: Blob;
  name: string;
  kind: MediaKind;
  created: number;
  /** Where it is in the vault once uploaded, so a second try does not send it again. */
  uploaded?: string;
}

export async function loadStaged(): Promise<StagedFile[]> {
  try {
    return ((await tx(STAGED, 'readonly', (s) => s.getAll())) as StagedFile[]).sort((a, b) => a.created - b.created);
  } catch {
    return []; // no database here (a private window): the files live only on the screen
  }
}

export async function keepStaged(item: StagedFile) {
  try {
    await tx(STAGED, 'readwrite', (s) => s.put(item));
  } catch {
    /* kept on the screen only */
  }
}

export async function dropStaged(id: string) {
  try {
    await tx(STAGED, 'readwrite', (s) => s.delete(id));
  } catch {
    /* nothing kept */
  }
}

export async function clearStaged() {
  try {
    await tx(STAGED, 'readwrite', (s) => s.clear());
  } catch {
    /* nothing kept */
  }
}
