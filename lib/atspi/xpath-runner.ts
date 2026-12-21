import {fork} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';

import {LRUCache} from 'lru-cache';

import {InvalidLocatorError} from '../locators/index.js';
import type {ObjectRef} from './transport.js';
import {listNodes} from './tree.js';
import type {NodeInfo} from './walker.js';

/** What one request may use before the process is stopped */
export interface XPathLimits {
  timeoutMs: number;
  /** Old-space heap of the process, which holds the tree too */
  heapMb: number;
}

/** What the process is asked: the attributes of an expression, or the nodes that it selects */
export interface XPathRequest {
  expression: string;
  select?: {
    /** The tree as JSON; null for the one sent last, which the process has kept as a document */
    tree: string | null;
    excludeRoot: boolean;
  };
}

/** Attributes, or positions of the selected nodes as `listNodes` orders them, or why there are none */
export type XPathReply =
  | {attributes: ReadonlySet<string> | 'all'}
  | {positions: number[]}
  | {invalid: string}
  | {failure: string};

/**
 * Handles the client's expression in a child process with limits, so that it cannot take the server down.
 * Not a worker thread: V8 aborts the whole process on some of its out-of-memory errors.
 */
export class XPathRunner {
  private child: ChildProcess | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** The tree that the process holds as a document */
  private sentTree: string | null = null;
  private readonly attributes = new LRUCache<string, ReadonlySet<string> | 'all'>({
    maxSize: ATTRIBUTE_CACHE_SIZE,
    sizeCalculation: (_, expression) => expression.length || 1,
  });

  constructor(private readonly limits: XPathLimits = DEFAULT_LIMITS) {}

  /**
   * @returns The attributes that the expression reads, see `collectRequestedAttributes`
   * @throws {InvalidLocatorError} If the expression cannot be parsed within the limits
   */
  async readAttributes(expression: string): Promise<ReadonlySet<string> | 'all'> {
    const cached = this.attributes.get(expression);
    if (cached) {
      return cached;
    }
    const reply = await this.takeTurn(async () => await this.exchange({expression}));
    const {attributes} = reply as {attributes: ReadonlySet<string> | 'all'};
    this.attributes.set(expression, attributes);
    return attributes;
  }

  /**
   * @param excludeRoot - See `selectNodes`
   * @returns The objects that the expression selects
   * @throws {InvalidLocatorError} If the expression cannot be evaluated within the limits or does not select nodes
   */
  async select(tree: NodeInfo, expression: string, excludeRoot = false): Promise<ObjectRef[]> {
    // References are left out, so trees that differ only in them share the document
    const json = JSON.stringify(tree);
    const reply = await this.takeTurn(async () => {
      const unchanged = this.child?.connected && json === this.sentTree;
      return await this.exchange({expression, select: {tree: unchanged ? null : json, excludeRoot}}, json);
    });
    const nodes = listNodes(tree);
    return (reply as {positions: number[]}).positions.map((position) => nodes[position].ref);
  }

  /** Ends the process; the runner cannot be used afterwards */
  close(): void {
    this.closed = true;
    this.stop();
  }

  /** Runs the requests one after the other; the limits of each apply when its turn comes */
  private async takeTurn<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.queue;
    const turn = (async () => {
      await previous;
      return await task();
    })();
    this.queue = Promise.allSettled([turn]);
    return await turn;
  }

  /** @param tree - What the process holds after this request */
  private async exchange(request: XPathRequest, tree?: string): Promise<XPathReply> {
    const child = await this.start();
    child.send(request);
    const outcome = await receive(child, this.limits.timeoutMs);
    const fail = (reason: string) => new InvalidLocatorError(reason, {selector: request.expression, strategy: 'xpath'});
    if (typeof outcome === 'string') {
      this.stop();
      this.checkOpen();
      throw fail(
        outcome === 'timeout'
          ? `the evaluation takes longer than ${this.limits.timeoutMs} ms`
          : `the evaluation needs more than ${this.limits.heapMb} MB of memory, or crashed`,
      );
    }
    const reply = outcome.message as XPathReply;
    if ('failure' in reply) {
      this.stop();
      throw new Error(`Cannot evaluate XPath: ${reply.failure}`);
    }
    this.sentTree = tree ?? this.sentTree;
    if ('invalid' in reply) {
      throw fail(reply.invalid);
    }
    return reply;
  }

  /** @returns The running process, started if there is none */
  private async start(): Promise<ChildProcess> {
    this.checkOpen();
    if (this.child?.connected) {
      return this.child;
    }
    this.stop();
    const child = fork(new URL('./xpath-process.js', import.meta.url), [], {
      execArgv: [`--max-old-space-size=${this.limits.heapMb}`],
      // Copies strings as they are, and keeps sets
      serialization: 'advanced',
      // A crashing process would dump its heap statistics into the server log
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    // Failures are seen by `receive`
    child.on('error', () => {});
    // An idle process must not keep the server from exiting
    child.unref();
    child.channel?.unref();
    this.child = child;
    // The first message only says that the process is ready
    if (typeof (await receive(child, START_TIMEOUT_MS)) === 'string') {
      this.stop();
      this.checkOpen();
      throw new Error('Cannot start the XPath process');
    }
    return child;
  }

  private stop(): void {
    this.child?.kill('SIGKILL');
    this.child = null;
    this.sentTree = null;
  }

  private checkOpen(): void {
    if (this.closed) {
      throw new Error('Cannot evaluate XPath: the session is closed');
    }
  }
}

const DEFAULT_LIMITS: XPathLimits = {timeoutMs: 10_000, heapMb: 512};
const START_TIMEOUT_MS = 30_000;
/** Total length of the expressions whose attributes are remembered */
const ATTRIBUTE_CACHE_SIZE = 100_000;

/** @returns The next message of the process, or why there is none */
async function receive(child: ChildProcess, timeoutMs: number): Promise<{message: unknown} | 'exit' | 'timeout'> {
  return await new Promise((resolve) => {
    const finish = (outcome: {message: unknown} | 'exit' | 'timeout') => {
      clearTimeout(timer);
      child.off('message', onMessage).off('exit', onExit).off('error', onExit);
      resolve(outcome);
    };
    const onMessage = (message: unknown) => finish({message});
    const onExit = () => finish('exit');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    child.on('message', onMessage).on('exit', onExit).on('error', onExit);
  });
}
