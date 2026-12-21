import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {after, before, beforeEach, describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';
import {ConditionUnmetError, waitForCondition} from 'asyncbox';

import {launchApp, terminateApp} from '../../lib/atspi/app.js';
import {AtspiSession} from '../../lib/atspi/index.js';
import type {ObjectRef} from '../../lib/atspi/index.js';
import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_INVALID_PARAMS} from '../../lib/helper/protocol.js';

const LOG = {debug() {}, warn() {}} as unknown as AppiumLogger;
const TIMEOUT_MS = 30_000;
const SOURCE_VIEW = 'source_view';
const KEY_LEFTCTRL = 29;

interface InputInfo {
  backend: string;
  unicode: string;
}

// GNOME Calculator (GTK4) has a text field, which KCalc lacks; under KWin it is a Wayland client like any other
describe('native helper - Unicode typing on KWin', {timeout: 120_000}, () => {
  let helper: HelperClient;
  let session: AtspiSession;
  let app: ChildProcess;
  let appRef: ObjectRef;

  const findField = async (): Promise<ObjectRef> => {
    const [ref] = await session.prepareLookup('accessibility id', SOURCE_VIEW, {first: true})({
      appRef,
      window: null,
    });
    assert.ok(ref, `no element with the accessibility id ${SOURCE_VIEW}`);
    return ref;
  };
  const readText = async () => await session.getText(await findField());
  const expectText = async (expected: string) => {
    let actual: string | undefined;
    await waitForCondition(async () => (actual = await readText()) === expected, {waitMs: 5000, intervalMs: 50}).catch(
      (e) => {
        if (!ConditionUnmetError.is(e)) {
          throw e;
        }
      },
    );
    assert.equal(actual, expected);
  };

  before(async () => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    helper = HelperClient.start(path, LOG);
    session = await AtspiSession.connect();
    await session.enableAccessibility();
    app = launchApp({command: 'gnome-calculator'});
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
    // Select all and delete, with key codes, which do not depend on the layout
    await helper.request('input.key', {code: KEY_LEFTCTRL, down: true});
    await helper.request('input.key', {char: 'a', down: true});
    await helper.request('input.key', {char: 'a', down: false});
    await helper.request('input.key', {code: KEY_LEFTCTRL, down: false});
    await helper.request('input.key', {code: 14, down: true});
    await helper.request('input.key', {code: 14, down: false});
    await expectText('');
  });

  it('should type any character with the version 6 keysym request', async () => {
    const info = await helper.request<InputInfo>('input.info');
    assert.equal(info.backend, 'kwin');
    assert.equal(info.unicode, 'any');
    // Mixed with the keys of the US layout, in the order that they are given
    await helper.request('input.type', {text: '7é日😀ß€+Ж'});
    await expectText('7é日😀ß€+Ж');
  });

  it('should keep the order of characters with and without a key', async () => {
    await helper.request('input.type', {text: 'aéb日c'});
    await expectText('aéb日c');
  });

  it('should reject a character that has no keysym before typing anything', async () => {
    await assert.rejects(
      async () => await helper.request('input.type', {text: 'a\u0001'}),
      (e: unknown) => e instanceof HelperRequestError && e.code === ERROR_INVALID_PARAMS,
    );
    await expectText('');
  });
});
