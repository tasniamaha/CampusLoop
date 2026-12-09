// Shared photo upload for every form that creates something and then attaches photos to it
// (lost-and-found reports, resource listings). Browser-side; requests go through the /api/backend proxy.

export type UploadResult = { ok: true } | { ok: false; status: number; message: string };

/**
 * Uploads one file as the `files` field to `/api/backend{path}`. One photo per request keeps each
 * request small and gives real progress (fetch has no upload progress). On failure, `message`
 * reads after the file name, e.g. `"x.gif" is not a supported image...`.
 */
export function uploadPhotoTo(path: string, file: File, onProgress: (percent: number) => void): Promise<UploadResult> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/backend${path}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve({ ok: true });
      let message = `Upload failed (${xhr.status})`;
      try {
        const body = JSON.parse(xhr.responseText) as { message?: string | string[] };
        if (body.message) message = Array.isArray(body.message) ? body.message.join(', ') : body.message;
      } catch {
        /* not JSON */
      }
      if (xhr.status === 413) message = 'is larger than 5 MB.';
      // The API numbers files within a request; each request carries exactly one.
      resolve({ ok: false, status: xhr.status, message: message.replace(/^File #1 /, '') });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, message: 'could not be uploaded. Check your connection and try again.' });
    const form = new FormData();
    form.append('files', file);
    xhr.send(form);
  });
}

export type UploadQueueResult<T> = {
  /** The items that failed, each with the reason (reads after the file name). */
  failed: { item: T; message: string }[];
  /** True when the session expired (401): the queue stopped there and the caller should go to /login. */
  unauthorised: boolean;
};

/**
 * Uploads items one after another. `onStart` runs before each upload, `onDone` after each one.
 * Stops at the first 401; any other failure is recorded and the next item is tried.
 */
export async function uploadInOrder<T>(
  items: readonly T[],
  upload: (item: T) => Promise<UploadResult>,
  hooks: { onStart?: (item: T, index: number) => void; onDone?: (item: T, result: UploadResult) => void } = {},
): Promise<UploadQueueResult<T>> {
  const failed: { item: T; message: string }[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    hooks.onStart?.(item, i);
    const result = await upload(item);
    hooks.onDone?.(item, result);
    if (result.ok) continue;
    if (result.status === 401) return { failed, unauthorised: true };
    failed.push({ item, message: result.message });
  }
  return { failed, unauthorised: false };
}
