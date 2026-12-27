# Fitur

## Klien

- **uploadPackage** — kirim sekumpulan berkas lalu badan commit (upload paket, resume, dedupe). `src/client/upload.ts`
- **downloadFile** — unduh berkas per potongan, resume dan paralel (download, Range, unduhan). `src/client/download.ts`
- **Simpanan unduhan** — potongan di memori atau IndexedDB (`memoryStore`, `browserStore`, resume). `src/client/store.ts`
- **Pool koneksi** — menjalankan potongan pada beberapa koneksi (parallel). `src/client/pool.ts`
- **resilientRequest** — satu permintaan biasa dengan ulang otomatis (form, foto, single request). `src/client/request.ts`
- **Ulang dan deteksi macet** — aturan retry, backoff, stall watchdog, 429 (`shouldRetry`, `retryDelay`, `stallMs`). `src/client/request.ts`
- **Jeda offline** — menunggu jaringan kembali (offline, pause, `network`). `src/client/request.ts`
- **Antrean per tujuan** — upload bergiliran (queue, `waiting`). `src/client/turns.ts`
- **Status progres** — jumlah, kecepatan, koneksi, keadaan (`onProgress`, `state`, `failures`). `src/client/progress.ts`
- **Koneksi adaptif** — memilih jumlah koneksi paralel (concurrency, throughput). `src/client/adaptive.ts`
- **Transport browser** — XHR dengan progres kirim dan `fetch`. `src/client/transport.ts`
- **Transport Node** — untuk skrip, tes, dan bench (`nodeTransport`). `src/client/node.ts`
- **contentId** — sidik isi berkas (SHA-256). `src/client/content-id.ts`

## Data

- **Setelan TanStack Query** — nilai bawaan cache dan ulang (`dataDefaults`). `src/data/index.ts`
- **Penghubung socket** — kejadian server menandai data basi (`bindSocket`, invalidate, realtime). `src/data/index.ts`

## Server

- **Router upload** — endpoint protokol, kunci dan pemilik upload, pergantian versi (`createUploadRouter`, lock, owner, commit). `src/server/router.ts`
- **Folder staging** — potongan berkas, resume, pakai ulang berkas versi aktif, cek hash (chunk, ranges). `src/server/staging.ts`

## Bersama

- **Protokol** — tipe, nilai bawaan, kode error, hitungan rentang byte (`DEFAULTS`, `ERR`). `src/protocol.ts`

## Alat ukur

- **Bench** — bandingkan strategi koneksi pada jalur yang dibatasi (throttle proxy). `experiments/bench.ts`
- **Ceiling** — batas kecepatan server di localhost. `experiments/ceiling.ts`
- **Probe unduh** — ukur kecepatan unduh jalur nyata. `experiments/probe-download.mjs`
