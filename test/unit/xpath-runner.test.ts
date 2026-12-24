import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {after, describe, it} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {InvalidLocatorError, XPathRunner} from '../../lib/locators/index.js';
import type {XmlNode} from '../../lib/locators/index.js';
import type {XPathLimits} from '../../lib/locators/xpath-runner.js';
import type {SelectOptions} from '../../lib/locators/xpath-select.js';

/** Expressions that took the server down, or blocked it, when they were evaluated inside it */
const HUGE_SEQUENCE = '//*[reverse(1 to 200000000)[1] = 0]';
const NESTED_PATHS = '//*[count(//*/(//*/(//*/1))) = 0]';
const NESTED_REPLACE = `//*[string-length(${'replace('.repeat(9)}'aaaaaaaaaa'${",'a','aaaaaaaaaa')".repeat(9)}) = 0]`;
const HUGE_STRING = "//*[string-length(string-join((1 to 100000000) ! 'aaaaaaaaaaaaaaaaaaaaaaaa')) = 0]";
const BACKTRACKING = `//*[replace('${'a'.repeat(40)}!', '^(a+)+$', 'x') = '']`;

/** @returns The XPath process that `parent` started last */
const findChild = (parent = process.pid): number =>
  Number(execFileSync('pgrep', ['-n', '-P', String(parent), '-f', 'xpath-process']).toString());

describe('XPathRunner', () => {
  const runners: XPathRunner[] = [];
  const createRunner = (limits?: XPathLimits): XPathRunner => {
    const runner = new XPathRunner(limits);
    runners.push(runner);
    return runner;
  };
  const createNode = (tag: string, children: XmlNode[] = []): XmlNode => ({tag, attributes: {}, children});
  const tree = createNode(
    'root',
    Array.from({length: 299}, () => createNode('item')),
  );
  const select = async (runner: XPathRunner, expression: string, options?: SelectOptions) =>
    await runner.select(tree, expression, options);

  after(() => runners.forEach((runner) => runner.close()));

  it('gives the selected objects, each of them once', async () => {
    const runner = createRunner();
    assert.equal((await select(runner, '//*')).length, 300);
    assert.equal((await select(runner, '//*', {excludeRoot: true})).length, 299);
    assert.deepEqual(await select(runner, 'for $i in 1 to 1000 return /*'), [0]);
  });

  it('gives only the first element when asked to, without evaluating the rest', async () => {
    const runner = createRunner();
    assert.deepEqual(await select(runner, '//item', {first: true}), [1]);
    assert.deepEqual(await select(runner, '/*', {first: true, excludeRoot: true}), []);
    assert.deepEqual(await select(runner, '(., *)', {first: true, excludeRoot: true}), [1]);
    // The error behind the first element is only met when the whole result is read
    const failingLater = '/descendant::item[if (position() = 1) then true() else error()]';
    assert.deepEqual(await select(runner, failingLater, {first: true}), [1]);
    await assert.rejects(select(runner, failingLater), InvalidLocatorError);
  });

  it('reports an expression that cannot be used', async () => {
    const runner = createRunner();
    await assert.rejects(runner.select(tree, '//['), InvalidLocatorError);
    await assert.rejects(runner.select(tree, 'count(//*)'), /must select elements/);
    await assert.rejects(
      runner.select(tree, "error((), string-join((1 to 100000) ! 'a'))"),
      (e: InvalidLocatorError) => e.reason.length <= 2010,
    );
    // What is wrong follows the quoted expression, so it survives the clipping
    await assert.rejects(runner.select(tree, `//*[@name='${'a'.repeat(3000)}' and ]`), /XPST0003/);
  });

  it('stops an expression that needs too much memory, and goes on with the next one', async () => {
    const runner = createRunner({timeoutMs: 30_000, heapMb: 128});
    for (const expression of [HUGE_SEQUENCE, NESTED_PATHS, NESTED_REPLACE, HUGE_STRING]) {
      await assert.rejects(runner.select(tree, expression), /needs more than 128 MB|Invalid string length/);
    }
    assert.equal((await select(runner, '//*')).length, 300);
  });

  it('stops an expression that takes too long, and runs the ones that wait for it', async () => {
    const runner = createRunner({timeoutMs: 1000, heapMb: 128});
    const [slow, next] = await Promise.allSettled([runner.select(tree, BACKTRACKING), select(runner, '/*')]);
    assert.match(String((slow as PromiseRejectedResult).reason), /takes longer than 1000 ms/);
    assert.deepEqual((next as PromiseFulfilledResult<number[]>).value, [0]);
  });

  it('keeps the document of an unchanged tree, and builds that of a changed one', async () => {
    const runner = createRunner();
    const other = createNode('root', [createNode('other')]);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await runner.select(other, '//other'), [1]);
    }
    assert.deepEqual(await select(runner, '//other'), []);
    assert.deepEqual(await runner.select(other, '//other'), [1]);
  });

  it('reads the attributes of an expression within the limits too', async () => {
    const runner = createRunner({timeoutMs: 1000, heapMb: 512});
    assert.deepEqual(await runner.readAttributes('//*[@name]'), new Set(['name']));
    await assert.rejects(runner.readAttributes(`//*[(${'1,'.repeat(1_000_000)}1)]`), InvalidLocatorError);
  });

  it('keeps the limit whatever NODE_OPTIONS says', async () => {
    const before = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--max-old-space-size-percentage=50';
    try {
      const runner = createRunner({timeoutMs: 30_000, heapMb: 128});
      // Finite, so that it succeeds if the option wins
      await assert.rejects(runner.select(tree, '//*[reverse(1 to 3000000)[1] = 0]'), /needs more than 128 MB/);
    } finally {
      process.env.NODE_OPTIONS = before ?? '';
    }
  });

  it('does not blame the expression for a process that was killed', async () => {
    const runner = createRunner();
    await select(runner, '/*');
    const running = assert.rejects(
      runner.select(tree, BACKTRACKING),
      (e: Error) => !(e instanceof InvalidLocatorError) && /ended with SIGKILL/.test(e.message),
    );
    setTimeout(() => process.kill(findChild(), 'SIGKILL'), 500);
    await running;
  });

  it('ends an unused process, and starts another when needed', async () => {
    const runner = createRunner({timeoutMs: 10_000, heapMb: 128, idleTimeoutMs: 200});
    await select(runner, '/*');
    const first = findChild();
    await sleep(1000);
    assert.throws(() => process.kill(first, 0));
    assert.deepEqual(await select(runner, '/*'), [0]);
  });

  it('leaves no process behind when the server is killed during an evaluation', async () => {
    const module = new URL('../../lib/locators/index.js', import.meta.url).href;
    const script = `
      import {XPathRunner} from ${JSON.stringify(module)};
      const runner = new XPathRunner();
      const tree = {tag: 'a', attributes: {}, children: []};
      await runner.select(tree, '/*');
      runner.select(tree, ${JSON.stringify(BACKTRACKING)}).catch(() => {});
      process.stdout.write('busy');
    `;
    const server = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await once(server.stdout, 'data');
    await sleep(500);
    const child = findChild(server.pid);
    server.kill('SIGKILL');
    await sleep(2500);
    assert.throws(() => process.kill(child, 0));
  });

  it('stops a running expression when it is closed', async () => {
    const runner = createRunner();
    const running = assert.rejects(runner.select(tree, BACKTRACKING), /the session is closed/);
    setTimeout(() => runner.close(), 500);
    await running;
    await assert.rejects(runner.select(tree, '/*'), /the session is closed/);
  });
});
