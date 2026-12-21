import assert from 'node:assert/strict';
import {after, describe, it} from 'node:test';

import {InvalidLocatorError, XPathRunner} from '../../lib/locators/index.js';
import type {XmlNode} from '../../lib/locators/index.js';
import type {XPathLimits} from '../../lib/locators/xpath-runner.js';

/** Expressions that took the server down, or blocked it, when they were evaluated inside it */
const HUGE_SEQUENCE = '//*[reverse(1 to 200000000)[1] = 0]';
const NESTED_PATHS = '//*[count(//*/(//*/(//*/1))) = 0]';
const NESTED_REPLACE = `//*[string-length(${'replace('.repeat(9)}'aaaaaaaaaa'${",'a','aaaaaaaaaa')".repeat(9)}) = 0]`;
const HUGE_STRING = "//*[string-length(string-join((1 to 100000000) ! 'aaaaaaaaaaaaaaaaaaaaaaaa')) = 0]";
const BACKTRACKING = `//*[replace('${'a'.repeat(40)}!', '^(a+)+$', 'x') = '']`;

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
  const select = async (runner: XPathRunner, expression: string, excludeRoot = false) =>
    await runner.select(tree, expression, excludeRoot);

  after(() => runners.forEach((runner) => runner.close()));

  it('gives the selected objects, each of them once', async () => {
    const runner = createRunner();
    assert.equal((await select(runner, '//*')).length, 300);
    assert.equal((await select(runner, '//*', true)).length, 299);
    assert.deepEqual(await select(runner, 'for $i in 1 to 1000 return /*'), [0]);
  });

  it('reports an expression that cannot be used', async () => {
    const runner = createRunner();
    await assert.rejects(runner.select(tree, '//['), InvalidLocatorError);
    await assert.rejects(runner.select(tree, 'count(//*)'), /must select nodes/);
    await assert.rejects(
      runner.select(tree, "error((), string-join((1 to 100000) ! 'a'))"),
      (e: InvalidLocatorError) => e.reason.length <= 2000,
    );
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

  it('stops a running expression when it is closed', async () => {
    const runner = createRunner();
    const running = assert.rejects(runner.select(tree, BACKTRACKING), /the session is closed/);
    setTimeout(() => runner.close(), 500);
    await running;
    await assert.rejects(runner.select(tree, '/*'), /the session is closed/);
  });
});
