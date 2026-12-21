import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {after, before, beforeEach, describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {launchApp, terminateApp} from '../../lib/atspi/app.js';
import {AtspiSession, CoordType} from '../../lib/atspi/index.js';
import type {ObjectRef} from '../../lib/atspi/index.js';
import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_INVALID_PARAMS} from '../../lib/helper/protocol.js';

const LOG = {debug() {}, warn() {}} as unknown as AppiumLogger;
const TIMEOUT_MS = 30_000;
const LEFT = 0;
const KCALC = 'QApplication.MainWindow#1.KCalculator';
const INPUT_DISPLAY = `${KCALC}.calc_display_frame.input_display`;
const BUTTON_9 = `${KCALC}.numericPad.pb9`;
const CLEAR = `${KCALC}.rightPad.pbClear`;

interface InputInfo {
  backend: string;
  region: {x: number; y: number; width: number; height: number};
  layout: string | null;
  unicode: string;
}

interface DisplayInfo {
  id: string;
  rect: {x: number; y: number; width: number; height: number};
  pixelWidth: number;
  scale: number;
  primary: boolean;
}

// KCalc in a KWin session (.github/scripts/headless-kwin.sh): the helper reaches the compositor through KWin's fake input
describe('native helper - input on KWin', {timeout: 120_000}, () => {
  let helper: HelperClient;
  let session: AtspiSession;
  let app: ChildProcess;
  let appRef: ObjectRef;

  const find = async (id: string): Promise<ObjectRef> => {
    const [ref] = await session.prepareLookup('accessibility id', id, {first: true})({appRef, window: null});
    assert.ok(ref, `no element with the accessibility id ${id}`);
    return ref;
  };
  const expression = async () => await session.getText(await find(INPUT_DISPLAY));
  const expectExpression = async (expected: string) => {
    let actual: string | undefined;
    await waitForCondition(async () => (actual = await expression()) === expected, {
      waitMs: 5000,
      intervalMs: 50,
    }).catch((e) => {
      if (!ConditionUnmetError.is(e)) {
        throw e;
      }
    });
    assert.equal(actual, expected);
  };

  before(async () => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    helper = HelperClient.start(path, LOG);
    session = await AtspiSession.connect();
    await session.enableAccessibility();
    app = launchApp({command: 'kcalc'});
    await new Promise<void>((resolve, reject) => {
      app.once('spawn', () => resolve());
      app.once('error', reject);
    });
    const info = await session.waitForApplication(app.pid as number, TIMEOUT_MS);
    appRef = info.ref;
    await session.waitForStableTree(appRef, TIMEOUT_MS);
  });

  after(async () => {
    await helper?.stop();
    if (app) {
      await terminateApp(app);
    }
    session?.close();
  });

  beforeEach(async () => {
    await session.clickViaAction(await find(CLEAR));
  });

  it('should report KWin as the backend', async () => {
    const info = await helper.request<InputInfo>('input.info');
    assert.equal(info.backend, 'kwin');
    assert.ok(info.region.width > 0 && info.region.height > 0);
    assert.equal(info.layout, 'us');
  });

  it('should list the monitors that make up the pointer region', async () => {
    const {region} = await helper.request<InputInfo>('input.info');
    const {displays} = await helper.request<{displays: DisplayInfo[]}>('display.list');
    assert.ok(displays.length > 0);
    const right = Math.max(...displays.map((d) => d.rect.x + d.rect.width));
    const bottom = Math.max(...displays.map((d) => d.rect.y + d.rect.height));
    assert.deepEqual(
      [Math.min(...displays.map((d) => d.rect.x)), Math.min(...displays.map((d) => d.rect.y)), right, bottom],
      [region.x, region.y, region.x + region.width, region.y + region.height],
    );
    assert.equal(displays.filter((d) => d.primary).length, 1, JSON.stringify(displays));
    for (const d of displays) {
      assert.ok(d.id && d.scale >= 1 && d.pixelWidth > 0, JSON.stringify(d));
    }
  });

  it('should type text into the focused window', async () => {
    await helper.request('input.type', {text: '12'});
    await expectExpression('12');
  });

  it('should click at a screen position', async () => {
    const {windows} = await helper.request<{windows: Array<{client: {x: number; y: number}}>}>('window.list', {
      pid: app.pid,
    });
    const button = await session.getExtents(await find(BUTTON_9), CoordType.Window);
    // The compositor says where the window is, which on several monitors need not be the middle of the screen
    const x = windows[0].client.x + button.x + button.width / 2;
    const y = windows[0].client.y + button.y + button.height / 2;
    await helper.request('input.pointerMove', {x, y});
    await helper.request('input.button', {button: LEFT, down: true});
    await helper.request('input.button', {button: LEFT, down: false});
    await expectExpression('9');
  });

  it('should reject a pointer position outside the screen', async () => {
    const {region} = await helper.request<InputInfo>('input.info');
    await assert.rejects(
      async () => await helper.request('input.pointerMove', {x: region.x + region.width, y: 0}),
      (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_INVALID_PARAMS,
    );
  });
});
