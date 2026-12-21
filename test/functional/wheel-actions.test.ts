import assert from 'node:assert/strict';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {ConditionUnmetError, sleep, waitForCondition} from 'asyncbox';
import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_TIMEOUT} from '../utils.js';

const SCROLL_APP = path.resolve('test', 'fixtures', 'scroll-app.py');
const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': SCROLL_APP,
};
const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

// The wheel source against a GTK 4 scrolled window; the app shows how far it has scrolled, in `offset x,y`
describe('W3C wheel actions', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    await driver.deleteSession();
  });

  const readOffset = async (): Promise<{x: number; y: number}> => {
    const [x, y] =
      /offset (\d+),(\d+)/
        .exec(await (await driver.$('~offset_label')).getText())
        ?.slice(1)
        .map(Number) ?? [];
    return {x, y};
  };
  /** The offset once it has stopped changing: the app follows the scroll a moment after the command returns */
  const readSettledOffset = async (): Promise<{x: number; y: number}> => {
    let last = await readOffset();
    let round = 0;
    const isSettled = async () => {
      await sleep(100); // before the read, which the first check must not do right after `last`
      const previous = last;
      last = await readOffset();
      return last.x === previous.x && last.y === previous.y && (round++ > 2 || last.x + last.y > 0);
    };
    await waitForCondition(isSettled, {waitMs: 2000, intervalMs: 0}).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    return last;
  };
  const scroll = async (...actions: object[]) =>
    await driver.performActions([{type: 'wheel', id: 'wheel', actions}] as any);

  it('scrolls down and right by the deltas', async () => {
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 200});
    const down = await readSettledOffset();
    assert.ok(down.y > 0 && down.x === 0, JSON.stringify(down));
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 100, deltaY: 0});
    const right = await readSettledOffset();
    assert.ok(right.x > 0 && right.y === down.y, JSON.stringify(right));
  });

  it('scrolls up with a negative delta, and further with a larger one', async () => {
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 100});
    const small = (await readSettledOffset()).y;
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 300});
    const large = (await readSettledOffset()).y;
    assert.ok(large > small, `${large} after ${small}`);
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: -100});
    assert.ok((await readSettledOffset()).y < large);
  });

  it('scrolls over a duration and ends on the same offset as one scroll', async () => {
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 200});
    const atOnce = (await readSettledOffset()).y;
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: -200});
    await readSettledOffset();
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 200, duration: 400});
    // GTK rounds each smooth step, so many small steps can end a few pixels short of one big step
    const ended = (await readSettledOffset()).y;
    assert.ok(Math.abs(ended - atOnce) <= atOnce * 0.02, `ended at ${ended}, not near ${atOnce}`);
  });

  it('scrolls at an element', async () => {
    const scroller = await driver.$('~scroller');
    await scroll({
      type: 'scroll',
      x: 0,
      y: 0,
      deltaX: 0,
      deltaY: 200,
      origin: {[W3C_ELEMENT_KEY]: scroller.elementId},
    });
    assert.ok((await readSettledOffset()).y > 0);
  });

  it('is done by linux: scroll', async () => {
    await driver.executeScript('linux: scroll', [{x: 180, y: 200, deltaY: 200}]);
    assert.ok((await readSettledOffset()).y > 0);
  });

  it('refuses a pointer origin', async () => {
    await assert.rejects(
      async () => await scroll({type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 1, origin: 'pointer'}),
      /origin/,
    );
  });
});
