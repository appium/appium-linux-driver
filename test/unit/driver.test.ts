import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {LinuxDriver} from '../../lib/driver.js';
import {ElementRegistry} from '../../lib/element-registry.js';
import {executeMethodMap} from '../../lib/execute-method-map.js';
import {createRef} from '../helpers/fake-transport.js';

describe('LinuxDriver', () => {
  it('should exist', () => {
    assert.ok(LinuxDriver);
  });

  it('declares the supported locator strategies and capabilities', () => {
    const driver = new LinuxDriver({} as any);
    assert.deepEqual(driver.locatorStrategies, [
      'xpath',
      'id',
      'accessibility id',
      'name',
      'class name',
      '-linux predicate string',
      '-linux class chain',
    ]);
    for (const cap of [
      'appPath',
      'arguments',
      'environment',
      'processId',
      'noReset',
      'launchTimeout',
      'searchAllWindows',
      'skipAppKill',
      'webviewEnabled',
      'webviewDevtoolsPort',
      'chromedriverExecutable',
      'chromedriverExecutableDir',
    ]) {
      assert.ok(cap in driver.desiredCapConstraints, `${cap} is not declared`);
    }
  });

  it('refuses commands without a session', () => {
    const driver = new LinuxDriver({} as any);
    assert.throws(() => driver.requireApp(), /no active session/);
  });

  it('maps every execute method to an implemented command', () => {
    for (const {command} of Object.values(executeMethodMap)) {
      assert.equal(typeof (LinuxDriver.prototype as any)[command], 'function', `${command} is missing`);
    }
  });

  it('implements the element commands it advertises', () => {
    for (const name of [
      'click',
      'clear',
      'setValue',
      'getText',
      'getName',
      'getAttribute',
      'getElementRect',
      'elementDisplayed',
      'elementEnabled',
      'elementSelected',
      'findElOrEls',
      'getPageSource',
      'getWindowHandle',
      'getWindowHandles',
      'getWindowRect',
      'setWindow',
    ]) {
      assert.equal(typeof (LinuxDriver.prototype as any)[name], 'function', `${name} is missing`);
    }
  });
});

describe('ElementRegistry', () => {
  it('hands out one id per accessible object', () => {
    const registry = new ElementRegistry();
    const a = registry.register(createRef('/a'));
    assert.equal(registry.register(createRef('/a')), a);
    assert.notEqual(registry.register(createRef('/b')), a);
    assert.deepEqual(registry.resolve(a), createRef('/a'));
  });

  it('evicts the least recently used element once the limit is reached', () => {
    const registry = new ElementRegistry(2);
    const a = registry.register(createRef('/a'));
    const b = registry.register(createRef('/b'));
    registry.resolve(a); // /b is now the least recently used
    registry.register(createRef('/c'));
    assert.deepEqual(registry.resolve(a), createRef('/a'));
    assert.throws(() => registry.resolve(b), /Unknown or expired element id/);
  });

  it('registers a batch so that its first elements are evicted last', () => {
    const registry = new ElementRegistry(3);
    const [a, b, c] = registry.registerAll([createRef('/a'), createRef('/b'), createRef('/c')]);
    registry.register(createRef('/d')); // evicts the least recently used element
    assert.throws(() => registry.resolve(c), /Unknown or expired element id/);
    assert.deepEqual(registry.resolve(a), createRef('/a'));
    assert.deepEqual(registry.resolve(b), createRef('/b'));
  });

  it('takes the first matches that fit and says whether some were left out', () => {
    const registry = new ElementRegistry(2);
    const refs = [createRef('/a'), createRef('/b'), createRef('/c')];
    assert.deepEqual(registry.takeFitting(refs), {refs: refs.slice(0, 2), overflow: true});
    assert.deepEqual(registry.takeFitting(refs.slice(0, 2)), {refs: refs.slice(0, 2), overflow: false});
  });

  it('gives an evicted object a fresh id and does not leak the reverse index', () => {
    const registry = new ElementRegistry(1);
    const a = registry.register(createRef('/a'));
    registry.register(createRef('/b'));
    const again = registry.register(createRef('/a'));
    assert.notEqual(again, a);
    assert.deepEqual(registry.resolve(again), createRef('/a'));
    assert.equal((registry as unknown as {byRef: Map<string, string>}).byRef.size, 1);
  });

  it('rejects unknown ids and forgets everything on clear', () => {
    const registry = new ElementRegistry();
    const id = registry.register(createRef('/a'));
    registry.clear();
    assert.throws(() => registry.resolve(id), /Unknown or expired element id/);
  });
});
