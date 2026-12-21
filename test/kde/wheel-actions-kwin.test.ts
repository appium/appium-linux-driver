import assert from 'node:assert/strict';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {util} from 'appium/support.js';
import {ConditionUnmetError, sleep, waitForCondition} from 'asyncbox';

import {LinuxDriver} from '../../lib/driver.js';

const TIMEOUT_MS = 30_000;
const SCROLL_APP = path.resolve('test', 'fixtures', 'scroll-app.py');

// The wheel source through KWin's fake input, against a GTK 4 scrolled window that shows how far it has scrolled
describe('wheel actions on KWin', {timeout: 120_000}, () => {
  let driver: LinuxDriver;

  const readOffset = async (): Promise<{x: number; y: number}> => {
    const label = util.unwrapElement(await driver.findElement('accessibility id', 'offset_label'));
    const [x, y] =
      /offset (\d+),(\d+)/
        .exec(await driver.getText(label))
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
    await driver.performActions([{type: 'wheel', id: 'wheel', actions}] as ActionSequence[]);

  before(async () => {
    driver = new LinuxDriver({} as any);
    await driver.createSession({
      alwaysMatch: {
        platformName: 'linux',
        'appium:automationName': 'Linux',
        'appium:appPath': SCROLL_APP,
        'appium:launchTimeout': TIMEOUT_MS,
      },
      firstMatch: [{}],
    } as any);
  });

  after(async () => await driver?.deleteSession());

  it('scrolls down, then up', async () => {
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 200});
    const down = (await readSettledOffset()).y;
    assert.ok(down > 0, `scrolled to ${down}`);
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: -100});
    assert.ok((await readSettledOffset()).y < down);
  });

  it('scrolls to the right', async () => {
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 100, deltaY: 0});
    assert.ok((await readSettledOffset()).x > 0);
  });

  it('scrolls over a duration', async () => {
    const before = (await readSettledOffset()).y;
    await scroll({type: 'scroll', x: 180, y: 200, deltaX: 0, deltaY: 100, duration: 300});
    assert.ok((await readSettledOffset()).y > before);
  });
});
