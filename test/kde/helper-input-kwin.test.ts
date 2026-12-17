import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {after, before, beforeEach, describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';

import {AtspiSession, CoordType, launchApp, terminateApp} from '../../lib/atspi/index.js';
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

// KCalc in a KWin session (scripts/ci/headless-kwin.sh): the helper reaches the compositor through KWin's fake input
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
    const deadline = Date.now() + 5000;
    let actual = await expression();
    while (actual !== expected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      actual = await expression();
    }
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

  it('should type text into the focused window', async () => {
    await helper.request('input.type', {text: '12'});
    await expectExpression('12');
  });

  it('should click at a screen position', async () => {
    const {region} = await helper.request<InputInfo>('input.info');
    const [window] = await session.listWindows(appRef);
    const frame = await session.getExtents(window.ref, CoordType.Window);
    const button = await session.getExtents(await find(BUTTON_9), CoordType.Window);
    // The first window of a headless session is centered, which is a placement default, not a contract
    const x = region.x + (region.width - frame.width) / 2 + button.x + button.width / 2;
    const y = region.y + (region.height - frame.height) / 2 + button.y + button.height / 2;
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
