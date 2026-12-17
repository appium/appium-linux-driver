import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {errors} from 'appium/driver.js';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE, INPUT_PROTOCOL} from '../../lib/helper/protocol.js';
import type {CompositorWindow} from '../../lib/helper/windows.js';
import {FakeHelper, createHelperManager} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, createRef} from '../helpers/fake-transport.js';

const PID = 4242;
/** The content area of the window on the screen; AT-SPI positions of its elements start here */
const CLIENT = {x: 100, y: 50, width: 400, height: 300};

const WINDOW: CompositorWindow = {
  id: '{1}',
  pid: PID,
  title: 'Main',
  resourceClass: 'app',
  desktopFile: 'app',
  frame: {x: 100, y: 30, width: 400, height: 320},
  client: CLIENT,
  popup: false,
  minimized: false,
  fullscreen: false,
  maximized: false,
};

function createDriver(helper: FakeHelper): LinuxDriver {
  const fake = new FakeTransport([
    {path: '/root', role: ROLE.application, children: ['/w']},
    {path: '/w', role: ROLE.frame, name: 'Main', children: ['/button']},
    {path: '/button', role: ROLE.pushButton, name: 'OK'},
  ]);
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  (driver as any).appInfo = {ref: createRef('/root'), name: 'app', pid: PID};
  driver.helper = createHelperManager(helper);
  // The button is 40x20 at (10, 20) of its window
  driver.atspi.getExtents = async () => ({x: 10, y: 20, width: 40, height: 20});
  return driver;
}

function createHelper(): FakeHelper {
  const helper = new FakeHelper();
  helper.windows = [structuredClone(WINDOW)];
  helper.screen = {width: 1280, height: 800};
  return helper;
}

const mouse = (...actions: object[]) => [{type: 'pointer', id: 'mouse', actions}] as ActionSequence[];
const inputs = (helper: FakeHelper) => helper.requests.filter((r) => r.startsWith('input.'));

describe('W3C pointer actions', () => {
  it('moves relative to the content area of the window and clicks', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(
      mouse({type: 'pointerMove', x: 20, y: 30}, {type: 'pointerDown', button: 0}, {type: 'pointerUp', button: 0}),
    );
    assert.deepEqual(inputs(helper), ['input.pointerMove 120 80', 'input.button 0 true', 'input.button 0 false']);
  });

  it('moves relative to the pointer, which starts at the window origin', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(
      mouse(
        {type: 'pointerMove', x: 5, y: 5, origin: 'pointer'},
        {type: 'pointerMove', x: 10, y: -5, origin: 'pointer'},
      ),
    );
    assert.deepEqual(inputs(helper), ['input.pointerMove 105 55', 'input.pointerMove 115 50']);
    // The pointer stays where it was left, also for the next command
    await driver.performActions(mouse({type: 'pointerMove', x: 1, y: 1, origin: 'pointer'}));
    assert.equal(inputs(helper).at(-1), 'input.pointerMove 116 51');
  });

  it('moves to the center of an element, with an offset', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/button'))};
    await driver.performActions(mouse({type: 'pointerMove', x: 2, y: -3, origin: element}));
    // window (100, 50) + element (10, 20) + half of 40x20, plus the offset
    assert.deepEqual(inputs(helper), ['input.pointerMove 132 77']);
  });

  it('glides over the duration in steps and ends on the target', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(mouse({type: 'pointerMove', x: 0, y: 0}));
    const started = Date.now();
    await driver.performActions(mouse({type: 'pointerMove', x: 160, y: 0, duration: 100}));
    assert.ok(Date.now() - started >= 90);
    const moves = inputs(helper).slice(1);
    assert.ok(moves.length >= 4, `${moves.length} moves`);
    assert.equal(moves.at(-1), 'input.pointerMove 260 50');
    const xs = moves.map((m) => Number(m.split(' ')[1]));
    assert.deepEqual(
      xs,
      [...xs].sort((a, b) => a - b),
    );
  });

  it('runs a move that takes time together with the pauses and keys of the same tick', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const started = Date.now();
    await driver.performActions([
      ...mouse({type: 'pointerMove', x: 10, y: 10, duration: 80}),
      {type: 'key', id: 'k', actions: [{type: 'keyDown', value: 'a'}]},
      {type: 'none', id: 'n', actions: [{type: 'pause', duration: 80}]},
    ] as ActionSequence[]);
    // Both took 80 ms, at the same time
    assert.ok(Date.now() - started < 160);
    assert.ok(helper.requests.includes('input.key a true'));
  });

  it('presses a button once, and releases it on releaseActions', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(
      mouse({type: 'pointerDown', button: 0}, {type: 'pointerDown', button: 0}, {type: 'pointerDown', button: 2}),
    );
    assert.deepEqual(inputs(helper), ['input.button 0 true', 'input.button 0 true', 'input.button 2 true']);
    await driver.releaseActions();
    assert.equal(inputs(helper).at(-1), 'input.release');
  });

  it('releases the buttons and stops when a move fails', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () =>
        await driver.performActions(
          mouse(
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: 5000, y: 5},
            {type: 'pointerMove', x: 1, y: 1},
          ),
        ),
      (e: Error) => e instanceof errors.MoveTargetOutOfBoundsError,
    );
    assert.deepEqual(inputs(helper), ['input.button 0 true', 'input.pointerMove 5100 55', 'input.button 0 false']);
  });

  it('needs the compositor to tell where the window is', async () => {
    const helper = new FakeHelper(new HelperRequestError('no channel', ERROR_UNAVAILABLE));
    const driver = createDriver(helper);
    await assert.rejects(
      async () => await driver.performActions(mouse({type: 'pointerMove', x: 1, y: 1})),
      (e: Error) => e instanceof errors.UnsupportedOperationError,
    );
  });

  it('does not need the window for a button', async () => {
    const helper = createHelper();
    helper.windows = [];
    const driver = createDriver(helper);
    await driver.performActions(mouse({type: 'pointerDown', button: 0}, {type: 'pointerCancel'}));
    assert.deepEqual(inputs(helper), ['input.button 0 true']);
  });

  it('is unsupported on a helper that does not track buttons', async () => {
    const helper = createHelper();
    helper.protocol = INPUT_PROTOCOL;
    await assert.rejects(
      async () => await createDriver(helper).performActions(mouse({type: 'pointerDown', button: 0})),
      (e: Error) => e instanceof errors.UnsupportedOperationError,
    );
  });

  it('refuses a pen and a touch screen, and unknown pointer types', async () => {
    const driver = createDriver(createHelper());
    for (const [pointerType, error] of [
      ['pen', errors.UnsupportedOperationError],
      ['touch', errors.UnsupportedOperationError],
      ['finger', errors.InvalidArgumentError],
    ] as const) {
      await assert.rejects(
        async () =>
          await driver.performActions([{type: 'pointer', id: 'p', parameters: {pointerType}, actions: []}] as any),
        (e: Error) => e instanceof error,
        pointerType,
      );
    }
  });

  it('rejects malformed pointer actions before it moves anything', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    for (const action of [
      {type: 'pointerMove', x: 1.5, y: 2},
      {type: 'pointerMove', x: 1},
      {type: 'pointerMove', x: 1, y: 2, duration: -1},
      {type: 'pointerMove', x: 1, y: 2, origin: 'screen'},
      {type: 'pointerMove', x: 1, y: 2, origin: {}},
      {type: 'pointerDown'},
      {type: 'pointerDown', button: 5},
      {type: 'pointerUp', button: -1},
      {type: 'keyDown', value: 'a'},
    ]) {
      await assert.rejects(
        async () => await driver.performActions(mouse({type: 'pointerDown', button: 0}, action)),
        (e: Error) => e instanceof errors.InvalidArgumentError,
        JSON.stringify(action),
      );
    }
    assert.deepEqual(helper.requests, []);
  });

  it('counts the duration of a move in the limit of the total time', async () => {
    const driver = createDriver(createHelper());
    const slow = {type: 'pointerMove', x: 0, y: 0, duration: 300_000};
    await assert.rejects(async () => await driver.performActions(mouse(slow, slow, slow)), /add up to/);
  });
});
