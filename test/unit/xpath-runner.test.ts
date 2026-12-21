import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {getRefPath} from '../../lib/atspi/transport.js';
import {walkTree} from '../../lib/atspi/walker.js';
import type {NodeInfo} from '../../lib/atspi/walker.js';
import {XPathRunner} from '../../lib/atspi/xpath-runner.js';
import type {XPathLimits} from '../../lib/atspi/xpath-runner.js';
import {InvalidLocatorError} from '../../lib/locators/index.js';
import {FakeTransport, createRef} from '../helpers/fake-transport.js';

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
  let tree: NodeInfo;
  const paths = async (runner: XPathRunner, expression: string, excludeRoot = false) =>
    (await runner.select(tree, expression, excludeRoot)).map((ref) => getRefPath(ref));

  before(async () => {
    const children = Array.from({length: 299}, (_, i) => `/n${i}`);
    const nodes = [{path: '/root', children}, ...children.map((path) => ({path}))];
    tree = await walkTree(new FakeTransport(nodes), createRef('/root'));
  });
  after(() => runners.forEach((runner) => runner.close()));

  it('gives the selected objects, each of them once', async () => {
    const runner = createRunner();
    assert.equal((await paths(runner, '//*')).length, 300);
    assert.equal((await paths(runner, '//*', true)).length, 299);
    assert.deepEqual(await paths(runner, 'for $i in 1 to 1000 return /*'), ['/root']);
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
    assert.equal((await paths(runner, '//*')).length, 300);
  });

  it('stops an expression that takes too long, and runs the ones that wait for it', async () => {
    const runner = createRunner({timeoutMs: 1000, heapMb: 128});
    const [slow, next] = await Promise.allSettled([runner.select(tree, BACKTRACKING), paths(runner, '/*')]);
    assert.match(String((slow as PromiseRejectedResult).reason), /takes longer than 1000 ms/);
    assert.deepEqual((next as PromiseFulfilledResult<string[]>).value, ['/root']);
  });

  it('keeps the document of an unchanged tree, and gives the references of the tree it is asked about', async () => {
    const runner = createRunner();
    assert.deepEqual(await paths(runner, '/*'), ['/root']);
    const moved = await walkTree(new FakeTransport([{path: '/moved'}]), createRef('/moved'));
    const alike = await walkTree(new FakeTransport([{path: '/alike'}]), createRef('/alike'));
    assert.deepEqual((await runner.select(moved, '/*')).map(getRefPath), ['/moved']);
    assert.deepEqual((await runner.select(alike, '/*')).map(getRefPath), ['/alike']);
    assert.deepEqual(await paths(runner, '/*'), ['/root']);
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
