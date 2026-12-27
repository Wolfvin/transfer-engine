// @WHAT: Ready-made setup for TanStack Query — default settings, and server events that mark cached data as old
// @PART:  data
// @ENTRY: dataDefaults, bindSocket
//
// @BEHAVIOR: Imports neither TanStack Query nor a socket library; the app installs those and passes its objects in.
//            Data keys start with the domain and then the scope, e.g. ['orders', outletId, filter]: an event routed to
//            ['orders', outletId] marks every list and filter under it. See docs/DATA.md for the rules.

/** `new QueryClient({ defaultOptions: dataDefaults })` */
export const dataDefaults = {
  queries: { staleTime: 30_000, retry: 2 },
  mutations: { retry: 0 },
} as const;

/** The part of a QueryClient used here. */
export interface DataClient {
  invalidateQueries(filters: { queryKey: readonly unknown[] }): unknown;
}

/** The part of a Socket.IO client socket used here. */
export interface EventSocket {
  connected?: boolean;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

/** Server event → the data keys it makes old. */
export type EventRoutes = Record<string, ReadonlyArray<readonly unknown[]>>;

/**
 * Wires server events to the cache. Events in a burst are merged per key. After a reconnect every routed key is marked,
 * because what was sent while disconnected is gone. Returns the unbind.
 */
export function bindSocket(client: DataClient, socket: EventSocket, routes: EventRoutes, o: { debounceMs?: number } = {}): () => void {
  const debounceMs = o.debounceMs ?? 400;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const mark = (key: readonly unknown[]) => {
    const name = JSON.stringify(key);
    clearTimeout(timers.get(name));
    timers.set(name, setTimeout(() => {
      timers.delete(name);
      client.invalidateQueries({ queryKey: key });
    }, debounceMs));
  };

  const listeners: [string, () => void][] = Object.entries(routes).map(([event, keys]) => [event, () => keys.forEach(mark)]);
  let connectedBefore = socket.connected === true;
  listeners.push(['connect', () => {
    if (connectedBefore) Object.values(routes).flat().forEach(mark);
    connectedBefore = true;
  }]);
  for (const [event, listener] of listeners) socket.on(event, listener);

  return () => {
    for (const [event, listener] of listeners) socket.off(event, listener);
    timers.forEach(clearTimeout);
  };
}
