import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Project root (one level above /server). */
export const APP_ROOT = path.resolve(here, '..');

/** Public interactive demo mode: no login required, admin/upload/MCP disabled, auto-resets hourly. */
export const DEMO_MODE = /^(1|true|yes)$/i.test(String(process.env.DEMO_MODE || ''));

/**
 * Where everything the user saves lives. It must sit OUTSIDE the deployed app
 * folder: on Hostinger every deploy creates a fresh app directory, while the
 * site's home folder survives.
 */
export const DATA_DIR = path.resolve(
  process.env.BRAIN_VAULT_DATA || path.join(os.homedir(), DEMO_MODE ? 'brain-vault-demo-data' : 'brain-vault-data'),
);

export const VAULT_DIR = path.join(DATA_DIR, 'vault');
export const SYSTEM_DIR = path.join(DATA_DIR, 'system');
export const TRASH_DIR = path.join(SYSTEM_DIR, 'trash');
export const UPLOAD_TMP_DIR = path.join(SYSTEM_DIR, 'uploads');

export const INBOX = 'Inbox';
export const DAILY = 'Daily';
export const ATTACHMENTS = 'attachments';
/** Notes in this folder are layouts to start new notes from. They stay out of lists, tasks and the graph. */
export const TEMPLATES = 'Templates';

export const SESSION_DAYS = 90;
export const SESSION_COOKIE = 'bv_session';
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
export const CHUNK_BYTES = 8 * 1024 * 1024;
export const TRASH_DAYS = 30;
/** Files larger than this are left out of the GitHub backup. */
export const GIT_MAX_FILE_BYTES = 25 * 1024 * 1024;

export const IS_PROD = process.env.NODE_ENV === 'production';
export const PORT = Number(process.env.PORT) || 3000;
