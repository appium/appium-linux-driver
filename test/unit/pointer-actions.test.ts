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
    {path: '/root', role: ROLE.application, children: ['/w', '/w2', '/menu']},
    {path: '/w', role: ROLE.frame, name: 'Main', children: ['/button']},
    {path: '/button', role: ROLE.pushButton, name: 'OK'},
    {path: '/w2', role: ROLE.frame, name: 'Second', children: ['/panel']},
    {path: '/panel', role: ROLE.panel, children: ['/button2']},
    {path: '/button2', role: ROLE.pushButton, name: 'Other'},
    {path: '/menu', role: ROLE.panel, children: ['/item']},
    {path: '/item', role: ROLE.pushButton, name: 'Item'},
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
  helper.windows = [
    structuredClone(WINDOW),
    {...structuredClone(WINDOW), id: '{2}', title: 'Second', client: {x: 700, y: 400, width: 400, height: 300}},
  ];
  helper.screen = {width: 1280, height: 800};
  return helper;
}

const buildMouseActions = (...actions: object[]) => [{type: 'pointer', id: 'mouse', actions}] as ActionSequence[];
const getInputRequests = (helper: FakeHelper) => helper.requests.filter((r) => r.startsWith('input.'));

describe('W3C pointer actions', () => {
  it('moves relative to the content area of the window and clicks', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(
      buildMouseActions(
        {type: 'pointerMove', x: 20, y: 30},
        {type: 'pointerDown', button: 0},
        {type: 'pointerUp', button: 0},
      ),
    );
    assert.deepEqual(getInputRequests(helper), [
      'input.pointerMove 120 80',
      'input.button 0 true',
      'input.button 0 false',
    ]);
  });

  it('moves relative to the pointer, which starts at the window origin', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(
      buildMouseActions(
        {type: 'pointerMove', x: 5, y: 5, origin: 'pointer'},
        {type: 'pointerMove', x: 10, y: -5, origin: 'pointer'},
      ),
    );
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 105 55', 'input.pointerMove 115 50']);
    // The pointer stays where it was left, also for the next command
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 1, y: 1, origin: 'pointer'}));
    assert.equal(getInputRequests(helper).at(-1), 'input.pointerMove 116 51');
  });

  it('moves to the center of an element, with an offset', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/button'))};
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 2, y: -3, origin: element}));
    // window (100, 50) + element (10, 20) + half of 40x20, plus the offset
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 132 77']);
  });

  it('glides over the duration in steps and ends on the target', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 0, y: 0}));
    const started = Date.now();
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 160, y: 0, duration: 100}));
    assert.ok(Date.now() - started >= 90);
    const moves = getInputRequests(helper).slice(1);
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
      ...buildMouseActions({type: 'pointerMove', x: 10, y: 10, duration: 80}),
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
      buildMouseActions(
        {type: 'pointerDown', button: 0},
        {type: 'pointerDown', button: 0},
        {type: 'pointerDown', button: 2},
      ),
    );
    assert.deepEqual(getInputRequests(helper), ['input.button 0 true', 'input.button 0 true', 'input.button 2 true']);
    await driver.releaseActions();
    assert.equal(getInputRequests(helper).at(-1), 'input.release');
  });

  it('releases the buttons and stops when a move fails', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () =>
        await driver.performActions(
          buildMouseActions(
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: 5000, y: 5},
            {type: 'pointerMove', x: 1, y: 1},
          ),
        ),
      (e: Error) => e instanceof errors.MoveTargetOutOfBoundsError,
    );
    assert.deepEqual(getInputRequests(helper), [
      'input.button 0 true',
      'input.pointerMove 5100 55',
      'input.button 0 false',
    ]);
  });

  it('needs the compositor to tell where the window is', async () => {
    const helper = new FakeHelper(new HelperRequestError('no channel', ERROR_UNAVAILABLE));
    const driver = createDriver(helper);
    await assert.rejects(
      async () => await driver.performActions(buildMouseActions({type: 'pointerMove', x: 1, y: 1})),
      (e: Error) => e instanceof errors.UnsupportedOperationError,
    );
  });

  it('does not need the window for a button', async () => {
    const helper = createHelper();
    helper.windows = [];
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerDown', button: 0}, {type: 'pointerCancel'}));
    assert.deepEqual(getInputRequests(helper), ['input.button 0 true']);
  });

  it('is unsupported on a helper that does not track buttons', async () => {
    const helper = createHelper();
    helper.protocol = INPUT_PROTOCOL;
    await assert.rejects(
      async () => await createDriver(helper).performActions(buildMouseActions({type: 'pointerDown', button: 0})),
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
      {type: 'pointerMove', x: '1', y: 2},
      {type: 'pointerMove', x: 1, y: null},
      {type: 'pointerMove', x: 1},
      {type: 'pointerMove', x: 1, y: 2, duration: -1},
      {type: 'pointerMove', x: 1, y: 2, origin: 'screen'},
      {type: 'pointerMove', x: 1, y: 2, origin: {}},
      {type: 'pointerDown'},
      {type: 'pointerDown', button: 1.5},
      {type: 'pointerUp', button: -1},
      {type: 'keyDown', value: 'a'},
    ]) {
      await assert.rejects(
        async () => await driver.performActions(buildMouseActions({type: 'pointerDown', button: 0}, action)),
        (e: Error) => e instanceof errors.InvalidArgumentError,
        JSON.stringify(action),
      );
    }
    assert.deepEqual(helper.requests, []);
  });

  it('counts the duration of a move in the limit of the total time', async () => {
    const driver = createDriver(createHelper());
    const slow = {type: 'pointerMove', x: 0, y: 0, duration: 300_000};
    await assert.rejects(async () => await driver.performActions(buildMouseActions(slow, slow, slow)), /add up to/);
  });

  it('measures an element from the window that contains it, not from the current one', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/button2'))};
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 0, y: 0, origin: element}));
    // the second window (700, 400) + the element (10, 20) + half of 40x20
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 730 430']);
  });

  it('refuses an element of a menu, which the compositor does not know as a window', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/item'))};
    await assert.rejects(
      async () => await driver.performActions(buildMouseActions({type: 'pointerMove', x: 0, y: 0, origin: element})),
      (e: Error) => e instanceof errors.UnsupportedOperationError && /menu or popup/.test(e.message),
    );
  });

  it('keeps the time of a move that takes time when the requests are slow', async () => {
    const helper = createHelper();
    helper.delayMs = 8;
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 0, y: 0}));
    const started = Date.now();
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 100, y: 0, duration: 320}));
    // 20 steps that take 8 ms each would add 160 ms if the requests were not counted
    assert.ok(Date.now() - started < 320 + 60, `took ${Date.now() - started} ms`);
  });

  it('moves in steps from the window corner when the pointer was not moved before', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 160, y: 0, duration: 100}));
    const moves = getInputRequests(helper);
    assert.ok(moves.length >= 4, `${moves.length} moves`);
    assert.equal(moves.at(-1), 'input.pointerMove 260 50');
    assert.ok(Number(moves[0].split(' ')[1]) < 200, moves[0]);
  });

  it('fails at once, without waiting for the other sources, and moves nothing afterwards', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const started = Date.now();
    await assert.rejects(
      async () =>
        await driver.performActions([
          ...buildMouseActions({type: 'pointerDown', button: 0}, {type: 'pointerMove', x: 5000, y: 0, duration: 100}),
          {
            type: 'none',
            id: 'n',
            actions: [
              {type: 'pause', duration: 0},
              {type: 'pause', duration: 60_000},
            ],
          },
        ] as ActionSequence[]),
      (e: Error) => e instanceof errors.MoveTargetOutOfBoundsError,
    );
    assert.ok(Date.now() - started < 2000);
    const requests = getInputRequests(helper);
    assert.equal(requests.at(-1), 'input.button 0 false');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(getInputRequests(helper).length, requests.length);
  });

  it('forgets the pointer position on releaseActions', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 200, y: 200}));
    await driver.releaseActions();
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 5, y: 5, origin: 'pointer'}));
    assert.equal(getInputRequests(helper).at(-1), 'input.pointerMove 105 55');
  });

  it('keeps tracking a pressed key when another key is released that was not pressed', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const actions = [
      {
        type: 'key',
        id: 'k',
        actions: [
          {type: 'keyDown', value: '\uE008'},
          {type: 'keyUp', value: 'a'},
          {type: 'keyDown', value: 'b'},
        ],
      },
    ] as unknown as ActionSequence[];
    // The third key request fails, as a helper that lost its connection would
    const request = helper.request.bind(helper);
    let calls = 0;
    helper.request = (async (method: string, params?: Record<string, unknown>) => {
      if (method === 'input.key' && ++calls === 3) {
        throw new Error('lost');
      }
      return await request(method, params);
    }) as typeof helper.request;
    await assert.rejects(async () => await driver.performActions(actions));
    // Shift (code 42) was pressed by the run and is released by its cleanup
    assert.equal(helper.requests.at(-1), 'input.key 42 false');
  });

  it('accepts one mouse, not several that would fight over the pointer', async () => {
    const driver = createDriver(createHelper());
    const mouse = (id: string) => ({type: 'pointer', id, actions: []});
    await assert.rejects(
      async () => await driver.performActions([mouse('a'), mouse('b')] as ActionSequence[]),
      (e: Error) => e instanceof errors.UnsupportedOperationError && /one mouse/.test(e.message),
    );
  });

  it('accepts fractional positions, and refuses a button that the mouse does not have as unsupported', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 10.5, y: 3.25}));
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 110.5 53.25']);
    await assert.rejects(
      async () => await driver.performActions(buildMouseActions({type: 'pointerDown', button: 5})),
      (e: Error) => e instanceof errors.UnsupportedOperationError && /button 5/.test(e.message),
    );
  });

  it('refuses pointer parameters that are not an object instead of acting as a mouse', async () => {
    const driver = createDriver(createHelper());
    for (const parameters of ['touch', null, 5, ['mouse']]) {
      await assert.rejects(
        async () => await driver.performActions([{type: 'pointer', id: 'p', parameters, actions: []}] as any),
        (e: Error) => e instanceof errors.InvalidArgumentError,
        JSON.stringify(parameters),
      );
    }
  });

  it('skips the steps that a slow request made late instead of stretching the move', async () => {
    const helper = createHelper();
    helper.delayMs = 40;
    const driver = createDriver(helper);
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 0, y: 0}));
    const before = getInputRequests(helper).length;
    const started = Date.now();
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 100, y: 0, duration: 320}));
    // 20 steps of 16 ms at 40 ms each would take 800 ms; the window lookup and the last step add a request each
    assert.ok(Date.now() - started < 320 + 4 * 40, `took ${Date.now() - started} ms`);
    const moves = getInputRequests(helper).slice(before);
    assert.ok(moves.length < 12, `${moves.length} moves`);
    assert.equal(moves.at(-1), 'input.pointerMove 200 50');
  });

  it('looks up the window of an element once per run, however many moves use it', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/button'))};
    await driver.performActions(
      buildMouseActions(...[0, 1, 2, 3].map((x) => ({type: 'pointerMove', x, y: 0, origin: element}))),
    );
    assert.equal(helper.requests.filter((r) => r.startsWith('window.list')).length, 1);
  });

  it('accepts at most 32 input sources in a call', async () => {
    const driver = createDriver(createHelper());
    const sources = Array.from({length: 33}, (_, i) => ({type: 'none', id: `n${i}`, actions: []}));
    await assert.rejects(
      async () => await driver.performActions(sources as ActionSequence[]),
      (e: Error) => e instanceof errors.InvalidArgumentError && /input sources/.test(e.message),
    );
  });
});
