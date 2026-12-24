import {fork} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';

import {LRUCache} from 'lru-cache';

import {InvalidLocatorError} from './errors.js';
import type {XmlNode} from './xml-document.js';
import type {SelectOptions} from './xpath-select.js';

/** What one request may use before the process is stopped */
export interface XPathLimits {
  timeoutMs: number;
  /** Old-space heap of the process, which holds the tree too */
  heapMb: number;
  /** How long an unused process is kept */
  idleTimeoutMs?: number;
}

/** What the process is asked: the attributes of an expression, or the nodes that it selects */
export interface XPathRequest {
  expression: string;
  select?: {
    /** The tree as JSON; null for the one sent last, which the process has kept as a document */
    tree: string | null;
    options: SelectOptions;
  };
}

/** Attributes, or positions of the selected elements, or why there are none */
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
  private idleTimer: NodeJS.Timeout | undefined;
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
   * @param options - See `selectElements`
   * @returns The positions of the elements that the expression selects
   * @throws {InvalidLocatorError} If the expression cannot be evaluated within the limits or does not select elements
   */
  async select(tree: XmlNode, expression: string, options: SelectOptions = {}): Promise<number[]> {
    const json = JSON.stringify(tree);
    const request = {expression, select: {tree: json, options}};
    const reply = await this.takeTurn(async () => await this.exchange(request));
    return (reply as {positions: number[]}).positions;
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

  private async exchange(request: XPathRequest): Promise<XPathReply> {
    clearTimeout(this.idleTimer);
    const child = await this.start();
    const {expression, select} = request;
    const tree = select?.tree;
    // Decided only now: a new process holds no document
    child.send(tree && tree === this.sentTree ? {expression, select: {...select, tree: null}} : request);
    const outcome = await receive(child, this.limits.timeoutMs);
    const fail = (reason: string) => new InvalidLocatorError(reason, {selector: expression, strategy: 'xpath'});
    if (outcome === 'timeout') {
      this.stop();
      throw fail(`the evaluation takes longer than ${this.limits.timeoutMs} ms`);
    }
    if ('end' in outcome) {
      this.stop();
      this.checkOpen();
      // Anything else, such as the OOM killer of the system, is not the fault of the expression
      if (!OUT_OF_MEMORY_ENDS.includes(outcome.end)) {
        throw new Error(`Cannot evaluate XPath: the process ended with ${outcome.end}`);
      }
      throw fail(`the evaluation needs more than ${this.limits.heapMb} MB of memory, or crashed (${outcome.end})`);
    }
    const reply = outcome.message as XPathReply;
    if ('failure' in reply) {
      this.stop();
      throw new Error(`Cannot evaluate XPath: ${reply.failure}`);
    }
    this.sentTree = tree ?? this.sentTree;
    this.idleTimer = setTimeout(() => this.stop(), this.limits.idleTimeoutMs ?? IDLE_TIMEOUT_MS).unref();
    if ('invalid' in reply) {
      throw fail(reply.invalid);
    }
    return reply;
  }

  /** @returns The running process, started if there is none */
  private async start(): Promise<ChildProcess> {
    this.checkOpen();
    if (this.child?.connected && this.child.exitCode === null && this.child.signalCode === null) {
      return this.child;
    }
    this.stop();
    const child = fork(new URL('./xpath-process.js', import.meta.url), [], {
      // Through the shell, as Node cannot keep its memory out of the core dump that running out of it writes;
      // the filter also applies when the dump goes to a program, which the size limit does not
      execPath: '/bin/sh',
      execArgv: ['-c', DUMPLESS_EXEC, process.execPath, `--max-old-space-size=${this.limits.heapMb}`],
      // Some heap options there would override the limit
      env: {...process.env, NODE_OPTIONS: ''},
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
    const ready = await receive(child, START_TIMEOUT_MS);
    if (ready === 'timeout' || 'end' in ready) {
      this.stop();
      this.checkOpen();
      throw new Error(`Cannot start the XPath process: ${ready === 'timeout' ? 'it is not ready' : ready.end}`);
    }
    return child;
  }

  private stop(): void {
    clearTimeout(this.idleTimer);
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
const IDLE_TIMEOUT_MS = 60_000;
const DUMPLESS_EXEC = 'ulimit -c 0; echo 0 > /proc/self/coredump_filter; exec "$0" "$@"';
/** How a process ends when V8 cannot allocate */
const OUT_OF_MEMORY_ENDS = ['SIGABRT', 'SIGTRAP', 'exit code 134'];
/** Total length of the expressions whose attributes are remembered */
const ATTRIBUTE_CACHE_SIZE = 100_000;

type Outcome = {message: unknown} | {end: string} | 'timeout';

/** @returns The next message of the process, how it ended first, or that neither happened in time */
async function receive(child: ChildProcess, timeoutMs: number): Promise<Outcome> {
  return await new Promise((resolve) => {
    const finish = (outcome: Outcome) => {
      clearTimeout(timer);
      child.off('message', onMessage).off('exit', onExit).off('error', onError);
      resolve(outcome);
    };
    const onMessage = (message: unknown) => finish({message});
    const onExit = (code: number | null, signal: string | null) => finish({end: signal ?? `exit code ${code}`});
    const onError = (error: Error) => {
      // A process that was started reports its end with `exit`
      if (child.pid === undefined) {
        finish({end: error.message});
      }
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    child.on('message', onMessage).on('exit', onExit).on('error', onError);
  });
}
