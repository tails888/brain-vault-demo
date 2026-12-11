import { ApiError, type Attachment } from './api';

/**
 * Sends a file to the vault. Small files go in one request; big ones go in
 * 8 MB pieces and pick up where they left off if the connection drops.
 */

const SINGLE_SHOT_LIMIT = 6 * 1024 * 1024;
const MAX_BYTES = 500 * 1024 * 1024;

interface XhrResult {
  status: number;
  data: any;
}

function send(method: string, url: string, body: Blob | string | null, headers: Record<string, string>, onProgress?: (loaded: number) => void) {
  return new Promise<XhrResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = true;
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    if (onProgress) xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      let data: any = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      resolve({ status: xhr.status, data });
    };
    xhr.onerror = () => reject(new ApiError('No internet connection.', 0));
    xhr.ontimeout = () => reject(new ApiError('No internet connection.', 0));
    xhr.send(body);
  });
}

function check(result: XhrResult) {
  if (result.status >= 200 && result.status < 300) return result.data;
  throw new ApiError(result.data?.error || 'The upload did not work. Please try again.', result.status, result.data);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function fileName(file: Blob, fallback = 'file') {
  return (file as File).name || fallback;
}

export async function uploadFile(file: Blob, name: string, onProgress?: (fraction: number) => void): Promise<Attachment> {
  if (file.size > MAX_BYTES) throw new ApiError(`"${name}" is too big. The limit is 500 MB per file.`, 413);
  if (file.size === 0) throw new ApiError(`"${name}" is empty.`, 400);
  const type = file.type || 'application/octet-stream';

  if (file.size <= SINGLE_SHOT_LIMIT) {
    const url = `/api/attachments?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`;
    const result = await send('POST', url, file, { 'Content-Type': 'application/octet-stream' }, (loaded) => onProgress?.(loaded / file.size));
    onProgress?.(1);
    return check(result);
  }

  const id = await sendInPieces(file, name, type, onProgress);
  onProgress?.(1);
  return check(await send('POST', `/api/uploads/${id}/finish`, null, {}));
}

/** Send a file in 8 MB pieces, picking up where it left off after a dropped connection. Answers the upload's id. */
async function sendInPieces(file: Blob, name: string, type: string, onProgress?: (fraction: number) => void): Promise<string> {
  const start = check(await send('POST', '/api/uploads', JSON.stringify({ name, size: file.size, type }), { 'Content-Type': 'application/json' }));
  const id: string = start.id;
  const chunkSize: number = start.chunkSize || 8 * 1024 * 1024;
  let offset = 0;
  let failures = 0;

  while (offset < file.size) {
    const piece = file.slice(offset, Math.min(offset + chunkSize, file.size));
    try {
      const result = await send('PUT', `/api/uploads/${id}?offset=${offset}`, piece, { 'Content-Type': 'application/octet-stream' }, (loaded) =>
        onProgress?.((offset + loaded) / file.size),
      );
      if (result.status === 409 && typeof result.data?.offset === 'number') {
        offset = result.data.offset; // server already has a different amount: continue from there
        continue;
      }
      offset = check(result).offset;
      failures = 0;
    } catch (err) {
      const offline = err instanceof ApiError && err.offline;
      failures += 1;
      if (!offline || failures > 8) throw err;
      await wait(Math.min(15000, 1000 * 2 ** failures));
      try {
        const status = check(await send('GET', `/api/uploads/${id}`, null, {}));
        offset = status.offset;
      } catch {
        /* still offline: loop and try again */
      }
    }
  }
  return id;
}

/** Send a file to bring into the vault (a ZIP or Markdown). It is not kept as a file: the import reads it. Answers its id. */
export async function uploadForImport(file: Blob, name: string, onProgress?: (fraction: number) => void): Promise<string> {
  if (file.size > MAX_BYTES) throw new ApiError(`"${name}" is too big. The limit is 500 MB per file.`, 413);
  if (file.size === 0) throw new ApiError(`"${name}" is empty.`, 400);
  const id = await sendInPieces(file, name, file.type || 'application/octet-stream', onProgress);
  onProgress?.(1);
  return id;
}
