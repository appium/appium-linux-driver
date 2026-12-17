/** Wraps an async operation, e.g. to limit how many of them run at once */
export type Limiter = <T>(op: () => Promise<T>) => Promise<T>;

/** @returns A negative number if `a` comes before `b` in document order; an ancestor comes before its descendants */
export function comparePaths(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return a.length - b.length;
}

/**
 * Runs at most `limit` operations at once. Waiting operations start in the order they were asked for, or, when
 * `isOrdered`, the one whose node comes first in document order starts first, so that a search that only needs
 * the first match explores the earliest branch before the later ones.
 *
 * @returns Makes a limiter for the operations on the node at the given path
 */
export function createOrderedLimiter(limit: number, isOrdered: boolean): (path: number[]) => Limiter {
  let active = 0;
  let sequence = 0;
  const waiting = new WaitQueue(isOrdered);

  return (path) =>
    async <T>(op: () => Promise<T>) => {
      if (active >= limit) {
        await new Promise<void>((resolve) => waiting.push({path, sequence: sequence++, start: resolve}));
      } else {
        active++;
      }
      try {
        return await op();
      } finally {
        const next = waiting.pop();
        if (next) {
          next.start(); // the finishing operation hands its slot over
        } else {
          active--;
        }
      }
    };
}

interface Waiter {
  path: number[];
  sequence: number;
  start: () => void;
}

/** A binary heap of the waiting operations: the next one to start comes out first */
class WaitQueue {
  private readonly heap: Waiter[] = [];

  constructor(private readonly isOrdered: boolean) {}

  push(waiter: Waiter): void {
    this.heap.push(waiter);
    let i = this.heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.isBefore(this.heap[i], this.heap[parent])) {
        break;
      }
      [this.heap[i], this.heap[parent]] = [this.heap[parent], this.heap[i]];
      i = parent;
    }
  }

  pop(): Waiter | undefined {
    const first = this.heap[0];
    const last = this.heap.pop();
    if (last && this.heap.length > 0) {
      this.heap[0] = last;
      this.siftDown();
    }
    return first;
  }

  private siftDown(): void {
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < this.heap.length && this.isBefore(this.heap[left], this.heap[smallest])) {
        smallest = left;
      }
      if (right < this.heap.length && this.isBefore(this.heap[right], this.heap[smallest])) {
        smallest = right;
      }
      if (smallest === i) {
        return;
      }
      [this.heap[i], this.heap[smallest]] = [this.heap[smallest], this.heap[i]];
      i = smallest;
    }
  }

  private isBefore(a: Waiter, b: Waiter): boolean {
    const order = this.isOrdered ? comparePaths(a.path, b.path) : 0;
    return order === 0 ? a.sequence < b.sequence : order < 0;
  }
}
