import assert from 'node:assert/strict';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {util} from 'appium/support.js';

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
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const next = await readOffset();
      if (next.x === last.x && next.y === last.y && (i > 2 || next.x + next.y > 0)) {
        return next;
      }
      last = next;
    }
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
