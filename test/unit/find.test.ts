import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Element} from '@appium/types';
import {errors} from 'appium/driver.js';
import {util} from 'appium/support.js';
import {withTimeout} from 'asyncbox';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {ElementRegistry} from '../../lib/element-registry.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

function createDriver(): LinuxDriver {
  const fake = new FakeTransport(createCalculatorApp());
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  return driver;
}

describe('findElOrEls', () => {
  it('finds elements with every strategy', async () => {
    const driver = createDriver();
    for (const [strategy, selector, count] of [
      ['xpath', '//button', 2],
      ['id', 'calc_7_button', 1],
      ['accessibility id', '42', 1],
      ['name', '7', 1],
      ['class name', 'button', 2],
      ['-linux predicate string', "role == 'button'", 2],
      ['-linux class chain', '**/button[`name == "7"`]', 1],
    ] as const) {
      assert.equal((await driver.findElOrEls(strategy, selector, true)).length, count, `${strategy} ${selector}`);
    }
  });

  it('reports a locator that cannot be used as an invalid selector, saying what is wrong', async () => {
    const driver = createDriver();
    const rejected = async (strategy: string, selector: string, message: RegExp) =>
      await assert.rejects(
        async () => await driver.findElOrEls(strategy, selector, true),
        (e: unknown) => {
          assert.ok(e instanceof errors.InvalidSelectorError, `${strategy} ${selector}: ${e}`);
          assert.match((e as Error).message, message);
          return true;
        },
      );
    await rejected(
      'css selector',
      'x',
      /^Invalid 'css selector' locator: the strategy is not supported; use one of: xpath, id/,
    );
    await rejected('-linux predicate string', "colour == 'x'", /Unknown property 'colour'.*\(at position 0\)/);
    await rejected(
      '-linux class chain',
      'a/b[0]',
      /^Invalid '-linux class chain' locator 'a\/b\[0\]': .*\(at position 3\)/,
    );
    await rejected('xpath', '//[', /^Invalid 'xpath' locator '\/\/\['/);
  });

  it('finds nothing with an xpath that selects no nodes', async () => {
    const driver = createDriver();
    assert.deepEqual(await driver.findElOrEls('xpath', 'count(//*)', true), []);
    await assert.rejects(async () => await driver.findElOrEls('xpath', 'count(//*)', false), errors.NoSuchElementError);
  });

  it('does not wait for the implicit timeout before reporting an invalid locator', async () => {
    const driver = createDriver();
    driver.implicitWaitMs = 5000;
    const rejected = Promise.all([
      assert.rejects(async () => await driver.findElOrEls('-linux predicate string', 'x ~ y', false)),
      assert.rejects(async () => await driver.findElOrEls('xpath', '//[', false)),
    ]);
    await withTimeout(rejected, 1000);
  });

  it('reports a missing element as such, not as an invalid selector', async () => {
    const driver = createDriver();
    await assert.rejects(
      async () => await driver.findElOrEls('-linux predicate string', "name == 'nope'", false),
      errors.NoSuchElementError,
    );
  });
});

describe('elementsCacheOverflowPolicy', () => {
  function createOverflowDriver(maxSize: number): LinuxDriver {
    const driver = createDriver();
    driver.elements = new ElementRegistry(maxSize);
    return driver;
  }

  it('fails a find with more matches than the registry holds by default', async () => {
    const driver = createOverflowDriver(1);
    await assert.rejects(
      driver.findElOrEls('xpath', '//button', true),
      (e: Error) =>
        e instanceof errors.InvalidArgumentError &&
        /2 elements match xpath '\/\/button', but only 1 can be remembered.*'elementsCacheOverflowPolicy' setting to 'truncate'/.test(
          e.message,
        ),
    );
  });

  it('returns the first matches that fit with truncate', async () => {
    const full = createOverflowDriver(2);
    const [firstMatch] = (await full.findElOrEls('xpath', '//button', true)).map((e: Element) =>
      full.elements.resolve(util.unwrapElement(e)),
    );
    const driver = createOverflowDriver(1);
    await driver.updateSettings({elementsCacheOverflowPolicy: 'truncate'});
    const found = await driver.findElOrEls('xpath', '//button', true);
    assert.equal(found.length, 1);
    assert.deepEqual(driver.elements.resolve(util.unwrapElement(found[0])), firstMatch);
  });

  it('does not touch a find that fits', async () => {
    const driver = createOverflowDriver(2);
    assert.equal((await driver.findElOrEls('xpath', '//button', true)).length, 2);
  });

  it('rejects unknown values and keeps the previous one', async () => {
    const driver = createDriver();
    await assert.rejects(driver.updateSettings({elementsCacheOverflowPolicy: 'ignore'}), errors.InvalidArgumentError);
    assert.equal((await driver.getSettings()).elementsCacheOverflowPolicy, 'throw');
  });
});
