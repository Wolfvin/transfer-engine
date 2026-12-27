// @WHAT: Where the parts of an unfinished download are kept
// @PART:  client
// @ENTRY: memoryStore, browserStore

/** What must still be true of the file for the kept parts to be usable. */
export interface DownloadMeta {
  total: number;
  /** ETag or Last-Modified of the file; '' when the server sends neither. */
  tag: string;
  chunkBytes: number;
}

export interface SavedDownload extends DownloadMeta {
  parts: Map<number, Blob>;
}

export interface DownloadStore {
  load(key: string): Promise<SavedDownload | null>;
  /** Starts over for `key`: earlier parts are dropped. */
  begin(key: string, meta: DownloadMeta): Promise<void>;
  put(key: string, start: number, part: Blob): Promise<void>;
  clear(key: string): Promise<void>;
}

/** Keeps parts for as long as the store object lives: resume after a failure or cancel, not after the page is closed. */
export function memoryStore(): DownloadStore {
  const saved = new Map<string, SavedDownload>();
  return {
    load: async (key) => saved.get(key) ?? null,
    begin: async (key, meta) => void saved.set(key, { ...meta, parts: new Map() }),
    put: async (key, start, part) => void saved.get(key)?.parts.set(start, part),
    clear: async (key) => void saved.delete(key),
  };
}

const done = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const committed = (tx: IDBTransaction) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error);
});

/** Keeps parts in IndexedDB, so a download continues after the page was closed. Browser only. */
export function browserStore(name = 'transfer-engine'): DownloadStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('meta');
      request.result.createObjectStore('parts'); // key: [download key, start]
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = undefined; reject(request.error); };
  }));
  const write = async (change: (meta: IDBObjectStore, parts: IDBObjectStore) => void) => {
    const tx = (await open()).transaction(['meta', 'parts'], 'readwrite');
    change(tx.objectStore('meta'), tx.objectStore('parts'));
    await committed(tx);
  };
  const allParts = (key: string) => IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);
  return {
    async load(key) {
      const tx = (await open()).transaction(['meta', 'parts'], 'readonly');
      const parts = tx.objectStore('parts');
      const [meta, keys, blobs] = await Promise.all([
        done(tx.objectStore('meta').get(key) as IDBRequest<DownloadMeta | undefined>),
        done(parts.getAllKeys(allParts(key))),
        done(parts.getAll(allParts(key)) as IDBRequest<Blob[]>),
      ]);
      return meta ? { ...meta, parts: new Map(keys.map((k, i) => [(k as [string, number])[1], blobs[i]!])) } : null;
    },
    begin: (key, meta) => write((m, p) => { m.put(meta, key); p.delete(allParts(key)); }),
    put: (key, start, part) => write((_m, p) => void p.put(part, [key, start])),
    clear: (key) => write((m, p) => { m.delete(key); p.delete(allParts(key)); }),
  };
}
