// Shared photo upload (lib/upload-photo.ts), used by the lost-and-found and "List a resource" forms. npm test.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

const { uploadPhotoTo, uploadInOrder } = await import('../lib/upload-photo.ts');
const { uploadResourceImage, resourceHref } = await import('../lib/resources-api.ts');
const { uploadPhoto } = await import('../lib/lost-found-api.ts');

/** A stand-in XMLHttpRequest: records the request, then answers with `reply` on send. */
let sent;
let reply;
class FakeXhr {
  upload = {};
  open(method, url) { this.method = method; this.url = url; }
  send(body) {
    sent = { method: this.method, url: this.url, body };
    queueMicrotask(() => {
      if (reply === 'network') return this.onerror();
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
      this.status = reply.status;
      this.responseText = reply.body ?? '';
      this.onload();
    });
  }
}

const file = new File(['x'], 'mug.jpg', { type: 'image/jpeg' });

describe('uploadPhotoTo', () => {
  let original;
  beforeEach(() => { original = globalThis.XMLHttpRequest; globalThis.XMLHttpRequest = FakeXhr; sent = undefined; });
  afterEach(() => { globalThis.XMLHttpRequest = original; });

  it('posts one file as `files` through the proxy and reports progress', async () => {
    reply = { status: 201, body: '[]' };
    const progress = [];
    assert.deepEqual(await uploadPhotoTo('/resources/r1/images', file, (p) => progress.push(p)), { ok: true });
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/api/backend/resources/r1/images');
    assert.deepEqual(sent.body.getAll('files').map((f) => f.name), ['mug.jpg']);
    assert.deepEqual(progress, [25]);
  });

  it('turns the API message into text that reads after the file name', async () => {
    reply = { status: 400, body: JSON.stringify({ message: 'File #1 is not a valid JPEG, PNG or WebP image' }) };
    assert.deepEqual(await uploadPhotoTo('/p', file, () => {}), { ok: false, status: 400, message: 'is not a valid JPEG, PNG or WebP image' });
    reply = { status: 400, body: JSON.stringify({ message: ['a', 'b'] }) };
    assert.equal((await uploadPhotoTo('/p', file, () => {})).message, 'a, b');
  });

  it('413 says the size limit; a body that is not JSON falls back to the status', async () => {
    reply = { status: 413, body: '<html>' };
    assert.equal((await uploadPhotoTo('/p', file, () => {})).message, 'is larger than 5 MB.');
    reply = { status: 502, body: '<html>' };
    assert.equal((await uploadPhotoTo('/p', file, () => {})).message, 'Upload failed (502)');
  });

  it('a network error asks to check the connection', async () => {
    reply = 'network';
    assert.deepEqual(await uploadPhotoTo('/p', file, () => {}), { ok: false, status: 0, message: 'could not be uploaded. Check your connection and try again.' });
  });

  it('resource and lost-and-found uploads go to their own endpoints, ids encoded', async () => {
    reply = { status: 201 };
    await uploadResourceImage('a/b', file, () => {});
    assert.equal(sent.url, '/api/backend/resources/a%2Fb/images');
    await uploadPhoto('r9', file, () => {});
    assert.equal(sent.url, '/api/backend/lost-found/r9/photos');
    assert.equal(resourceHref('a/b'), '/resources/a%2Fb');
  });
});

describe('uploadInOrder', () => {
  const ok = { ok: true };
  const fail = (status, message) => ({ ok: false, status, message });

  it('uploads every item in order and reports no failures', async () => {
    const seen = [];
    const result = await uploadInOrder(['a', 'b', 'c'], async (item) => { seen.push(item); return ok; });
    assert.deepEqual(seen, ['a', 'b', 'c']);
    assert.deepEqual(result, { failed: [], unauthorised: false });
  });

  it('keeps going after a failure and returns only the failed items, for a retry', async () => {
    const replies = { a: ok, b: fail(400, 'is not a valid image'), c: ok, d: fail(0, 'could not be uploaded.') };
    const done = [];
    const result = await uploadInOrder(['a', 'b', 'c', 'd'], async (item) => replies[item], {
      onStart: (item, index) => done.push(`start ${item} ${index}`),
      onDone: (item, r) => done.push(`done ${item} ${r.ok}`),
    });
    assert.deepEqual(result.failed, [{ item: 'b', message: 'is not a valid image' }, { item: 'd', message: 'could not be uploaded.' }]);
    assert.equal(result.unauthorised, false);
    assert.deepEqual(done, ['start a 0', 'done a true', 'start b 1', 'done b false', 'start c 2', 'done c true', 'start d 3', 'done d false']);
  });

  it('stops at a 401 so the caller can send the user to log in', async () => {
    const seen = [];
    const result = await uploadInOrder(['a', 'b', 'c'], async (item) => { seen.push(item); return item === 'b' ? fail(401, 'Unauthorized') : ok; });
    assert.deepEqual(seen, ['a', 'b']);
    assert.deepEqual(result, { failed: [], unauthorised: true });
  });

  it('does nothing when there are no photos', async () => {
    let calls = 0;
    assert.deepEqual(await uploadInOrder([], async () => { calls++; return ok; }), { failed: [], unauthorised: false });
    assert.equal(calls, 0);
  });
});
