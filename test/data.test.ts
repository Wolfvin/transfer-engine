import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { bindSocket } from '../src/data';

const wait = () => new Promise((r) => setTimeout(r, 30));

describe('data: bindSocket', () => {
  const setup = () => {
    const socket = new EventEmitter();
    const marked: unknown[] = [];
    const client = { invalidateQueries: (f: { queryKey: readonly unknown[] }) => void marked.push(f.queryKey) };
    const unbind = bindSocket(client, socket, { 'order:new': [['orders', 1]], 'order:updated': [['orders', 1]], 'stock:updated': [['stock', 1]] }, { debounceMs: 5 });
    return { socket, marked, unbind };
  };

  it('marks the keys of an event, once for a burst', async () => {
    const { socket, marked } = setup();
    socket.emit('order:new');
    socket.emit('order:updated');
    await wait();
    assert.deepEqual(marked, [['orders', 1]]);
  });

  it('marks everything after a reconnect, not on the first connect; unbind stops it', async () => {
    const { socket, marked, unbind } = setup();
    socket.emit('connect');
    await wait();
    assert.equal(marked.length, 0);
    socket.emit('connect');
    await wait();
    assert.deepEqual(marked, [['orders', 1], ['stock', 1]]);
    unbind();
    socket.emit('stock:updated');
    await wait();
    assert.equal(marked.length, 2);
  });
});
