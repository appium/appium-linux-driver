import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {comparePaths, createOrderedLimiter} from '../../lib/atspi/document-order.js';

describe('comparePaths', () => {
  it('orders by document order, an ancestor before its descendants', () => {
    assert.ok(comparePaths([0], [1]) < 0);
    assert.ok(comparePaths([1], [0, 5]) > 0);
    assert.ok(comparePaths([1], [1, 0]) < 0);
    assert.equal(comparePaths([2, 3], [2, 3]), 0);
  });
});

describe('createOrderedLimiter', () => {
  /** Starts one operation that holds the only slot, queues the others, then releases them */
  async function runOrder(isOrdered: boolean, paths: number[][]): Promise<number[][]> {
    const limitAt = createOrderedLimiter(1, isOrdered);
    const started: number[][] = [];
    let release = () => {};
    const holder = limitAt([])(async () => await new Promise<void>((resolve) => (release = resolve)));
    const queued = paths.map(async (path) => await limitAt(path)(async () => void started.push(path)));
    release();
    await Promise.all([holder, ...queued]);
    return started;
  }

  it('starts waiting operations in document order when ordered', async () => {
    const paths = [[3], [1, 4], [0, 2], [1], [2]];
    assert.deepEqual(await runOrder(true, paths), [[0, 2], [1], [1, 4], [2], [3]]);
  });

  it('starts them in the order they were asked for otherwise', async () => {
    const paths = [[3], [1, 4], [0, 2]];
    assert.deepEqual(await runOrder(false, paths), paths);
  });

  it('keeps the order of operations on the same node', async () => {
    const started: string[] = [];
    const limitAt = createOrderedLimiter(1, true);
    let release = () => {};
    const holder = limitAt([])(async () => await new Promise<void>((resolve) => (release = resolve)));
    const queued = ['a', 'b', 'c'].map(async (name) => await limitAt([1])(async () => void started.push(name)));
    release();
    await Promise.all([holder, ...queued]);
    assert.deepEqual(started, ['a', 'b', 'c']);
  });

  it('never runs more than the limit at once', async () => {
    const limitAt = createOrderedLimiter(3, true);
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from(
        {length: 20},
        async (_, i) =>
          await limitAt([i % 4])(async () => {
            peak = Math.max(peak, ++running);
            await new Promise((resolve) => setTimeout(resolve, 1));
            running--;
          }),
      ),
    );
    assert.equal(peak, 3);
  });
});
