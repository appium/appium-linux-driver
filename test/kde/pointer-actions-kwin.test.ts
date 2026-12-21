import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {util} from 'appium/support.js';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {LinuxDriver} from '../../lib/driver.js';

const TIMEOUT_MS = 30_000;
const KCALC = 'QApplication.MainWindow#1.KCalculator';
const INPUT_DISPLAY = `${KCALC}.calc_display_frame.input_display`;
const BUTTON_9 = `${KCALC}.numericPad.pb9`;
const BUTTON_7 = `${KCALC}.numericPad.pb7`;
const CLEAR = `${KCALC}.rightPad.pbClear`;

const buildMouseActions = (...actions: object[]) => [{type: 'pointer', id: 'mouse', actions}] as ActionSequence[];

// W3C pointer actions through the driver against a real KWin; KCalc has a title bar that KWin draws, so the frame
// and the content area differ and the origin of the pointer has to be the content area
describe('pointer actions on KWin', {timeout: 120_000}, () => {
  let driver: LinuxDriver;

  const find = async (id: string) => await driver.findElement('accessibility id', id);
  const readDisplay = async () => await driver.getText(util.unwrapElement(await find(INPUT_DISPLAY)));
  const expectDisplay = async (expected: string) => {
    let actual: string | undefined;
    await waitForCondition(async () => (actual = await readDisplay()) === expected, {
      waitMs: 5000,
      intervalMs: 50,
    }).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.equal(actual, expected);
  };
  const click = async (element: object, x = 0, y = 0) =>
    await driver.performActions(
      buildMouseActions(
        {type: 'pointerMove', x, y, origin: element},
        {type: 'pointerDown', button: 0},
        {type: 'pointerUp', button: 0},
      ),
    );

  before(async () => {
    driver = new LinuxDriver({} as any);
    await driver.createSession({
      alwaysMatch: {
        platformName: 'linux',
        'appium:automationName': 'Linux',
        'appium:appPath': 'kcalc',
        'appium:launchTimeout': TIMEOUT_MS,
      },
      firstMatch: [{}],
    } as any);
  });

  after(async () => await driver?.deleteSession());

  it('has a window with a title bar that KWin draws, which the pointer origin leaves out', async () => {
    const [window] = await driver.helper.listWindows((driver as any).appInfo.pid);
    assert.ok(
      window.client.y > window.frame.y,
      `the client area starts at ${window.client.y}, the frame at ${window.frame.y}`,
    );
  });

  it('clicks the element that it moves to', async () => {
    await click(await find(CLEAR));
    await click(await find(BUTTON_9));
    await click(await find(BUTTON_7));
    await expectDisplay('97');
  });

  it('clicks a position of the content area, from the extents of the element', async () => {
    await click(await find(CLEAR));
    const id = util.unwrapElement(await find(BUTTON_9));
    const {x, y, width, height} = await driver.getElementRect(id);
    await driver.performActions(
      buildMouseActions(
        {type: 'pointerMove', x: x + Math.floor(width / 2), y: y + Math.floor(height / 2)},
        {type: 'pointerDown', button: 0},
        {type: 'pointerUp', button: 0},
      ),
    );
    await expectDisplay('9');
  });

  it('moves relative to the pointer, over time', async () => {
    await click(await find(CLEAR));
    await click(await find(BUTTON_9), -30, 0);
    await driver.performActions(
      buildMouseActions(
        {type: 'pointerMove', x: 0, y: 0, origin: await find(BUTTON_9), duration: 0},
        {type: 'pointerMove', x: 0, y: 0, origin: 'pointer', duration: 200},
        {type: 'pointerDown', button: 0},
        {type: 'pointerUp', button: 0},
      ),
    );
    await expectDisplay('99');
  });

  it('releases a pressed button on releaseActions', async () => {
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 1, y: 1}, {type: 'pointerDown', button: 0}));
    await driver.releaseActions();
  });

  it('refuses a position outside the screen', async () => {
    await assert.rejects(
      async () => await driver.performActions(buildMouseActions({type: 'pointerMove', x: 100_000, y: 1})),
      (e: Error) => e.name === 'MoveTargetOutOfBoundsError',
    );
  });
});
