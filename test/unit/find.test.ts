import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';
import {withTimeout} from 'asyncbox';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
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
    await rejected(
      'xpath',
      'count(//*)',
      /^Invalid 'xpath' locator 'count\(\/\/\*\)': The expression must select nodes/,
    );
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
