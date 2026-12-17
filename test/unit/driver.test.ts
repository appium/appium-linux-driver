import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {LinuxDriver} from '../../lib/driver.js';
import {ElementRegistry} from '../../lib/element-registry.js';
import {executeMethodMap} from '../../lib/execute-method-map.js';
import {ref} from '../helpers/fake-transport.js';

describe('LinuxDriver', () => {
  it('should exist', () => {
    assert.ok(LinuxDriver);
  });

  it('declares the supported locator strategies and capabilities', () => {
    const driver = new LinuxDriver({} as any);
    assert.deepEqual(driver.locatorStrategies, ['xpath', 'id', 'accessibility id', 'name', 'class name']);
    for (const cap of [
      'appPath',
      'arguments',
      'environment',
      'processId',
      'launchTimeout',
      'skipAppKill',
      'helperPath',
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
    ]) {
      assert.equal(typeof (LinuxDriver.prototype as any)[name], 'function', `${name} is missing`);
    }
  });
});

describe('ElementRegistry', () => {
  it('hands out one id per accessible object', () => {
    const registry = new ElementRegistry();
    const a = registry.register(ref('/a'));
    assert.equal(registry.register(ref('/a')), a);
    assert.notEqual(registry.register(ref('/b')), a);
    assert.deepEqual(registry.resolve(a), ref('/a'));
  });

  it('evicts the least recently used element once the limit is reached', () => {
    const registry = new ElementRegistry(2);
    const a = registry.register(ref('/a'));
    const b = registry.register(ref('/b'));
    registry.resolve(a); // /b is now the least recently used
    registry.register(ref('/c'));
    assert.deepEqual(registry.resolve(a), ref('/a'));
    assert.throws(() => registry.resolve(b), /Unknown or expired element id/);
  });

  it('gives an evicted object a fresh id and does not leak the reverse index', () => {
    const registry = new ElementRegistry(1);
    const a = registry.register(ref('/a'));
    registry.register(ref('/b'));
    const again = registry.register(ref('/a'));
    assert.notEqual(again, a);
    assert.deepEqual(registry.resolve(again), ref('/a'));
    assert.equal((registry as unknown as {byRef: Map<string, string>}).byRef.size, 1);
  });

  it('rejects unknown ids and forgets everything on clear', () => {
    const registry = new ElementRegistry();
    const id = registry.register(ref('/a'));
    registry.clear();
    assert.throws(() => registry.resolve(id), /Unknown or expired element id/);
  });
});
