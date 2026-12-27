# Plugging it into an app

## Server

1. Install and mount **before** any body parser:
   ```ts
   const engine = createUploadRouter({ resolve, commit });
   app.use('/api/things/:thingId/upload', engine.router);
   ```
2. `resolve(req)` — authenticate, authorise, and answer `{ key, liveDir, stagingDir }`. Throw `new UploadError(404, 'not_found')`
   (or 401/403) to refuse. `key` decides what is serialised: one upload per key at a time.
   Both folders must be on the same filesystem (live files are hard-linked into staging; the swap is a rename).
3. `commit.validate({ commitPath, stagingDir, req, target })` — read the commit body, check it against what was staged,
   return `{ keep: Set<id>, result }`. Throw `UploadError(400, 'your_code')` to refuse; nothing live changes.
   - Anything you write into `stagingDir` yourself (a manifest) must be listed in `commit.keepNames`.
4. `commit.afterSwap` — update your database, notify clients. It runs after the swap, so it must not throw for domain reasons.
5. Show "an upload is running" with `engine.isUploading(key)`; call `engine.forget(key)` when the target is deleted.
6. Serve the live folder however you like (static, `sendFile`, a CDN). Files are `f-<id>` inside `liveDir`.

Operational notes learned the hard way:
- Turn off Node's whole-request timeout (`server.requestTimeout = 0`) — a single request on a slow uplink can exceed its 300 s default.
- A reverse proxy must allow long request bodies and should not buffer them (Apache `ProxyPass … timeout=3600`; nginx `proxy_request_buffering off`).
- A CDN in front may cap request size (commonly ~100 MB on free plans); chunking keeps each request small.

## Client

```ts
await uploadPackage({
  endpoint, files, commit: { body }, headers: () => ({ Authorization: … }),
  concurrency: 'adaptive',          // or a fixed number
  onProgress, signal,
});
```
- `files[i].id` should be `await contentId(blob)` so the server can verify finished chunked files; any `[a-z0-9]{1,16}` works but is not verified.
- In a browser the default transport is XHR (real upload progress). In Node pass `transport: nodeTransport` from `transfer-engine/client/node`.
- After a failure or `AbortController.abort()` just call `uploadPackage` again with the same files: it resumes.
- Offline, the call waits (`progress.state === 'paused'`) until the network is back; only `signal` ends the wait. Give the
  user a cancel button. The browser's online/offline events are used; pass `network` to supply your own.
- `progress.state` is `waiting`, `transferring`, `retrying` or `paused`, with `failures` and the latest `error` code.
- `shouldRetry(failureCount, error)` and `retryDelay(failureCount, error)` replace the default retry rules.
- `commit.validate` and `commit.afterSwap` can run twice for one upload (the reply was lost): keep them repeatable.

## Download

No server router: serve the file with anything that answers `Range` requests (`express.static`, nginx, Apache).

```ts
import { browserStore, downloadFile } from 'transfer-engine/client';

const blob = await downloadFile({
  url: '/files/deck.bin',
  store: browserStore(),          // parts survive a closed page; default is memory, this call only
  headers: () => ({ Authorization: `Bearer ${token()}` }),
  onProgress: (p) => setProgress(p.done / p.total),
  signal,
});
```
- Parts are reused only if the file's `ETag` or `Last-Modified` still matches. With neither, pass `id` or nothing is resumed.
- `id` (from `contentId`) verifies the finished file.
- Set `key` when the url changes between calls (signed links).
- Across origins the server must expose `Content-Range` and `ETag` (`Access-Control-Expose-Headers`) and allow `Range`.
- The result is one `Blob`; saving it to disk is the app's job.

## One ordinary request instead of a package (a form post, one photo)

No server router needed — only the client half, in front of whatever endpoint you already have:

```ts
import { resilientRequest, defaultTransport } from 'transfer-engine/client';

const form = new FormData();
form.append('file', photo);
const reply = await resilientRequest({
  transport: defaultTransport(),           // XHR in a browser: real progress, so the stall watchdog works
  method: 'POST',
  url: '/api/things/42/photo',
  headers: () => ({ Authorization: `Bearer ${token()}` }),
  body: form,
  onBytes: (sent) => setProgress(sent),
  signal,
});
```

- Stalled while still sending → retried on a fresh connection (the server cannot have the whole body).
- POST whose body was fully sent then went quiet → **not** retried (it may have been processed). If your endpoint is safe to repeat
  (it overwrites by key, or de-duplicates), pass `idempotent: true`.
- PUT / DELETE / GET: network errors, stalls and 5xx are retried with backoff (1 s → 8 s, 5 tries); a 4xx never is.
- With the `fetch` transport there is no progress channel, so the watchdog is off (a slow upload would look stalled).

