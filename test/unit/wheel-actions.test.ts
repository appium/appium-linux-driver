import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {errors} from 'appium/driver.js';

import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE, POINTER_PROTOCOL} from '../../lib/helper/protocol.js';
import {FakeHelper} from '../helpers/fake-helper.js';
import {createRef} from '../helpers/fake-transport.js';
import {
  buildMouseActions,
  buildWheelActions,
  createDriver,
  createHelper,
  getInputRequests,
} from '../helpers/mouse-session.js';

// The window of the fixture has its content area at (100, 50); the button is 40x20 at (10, 20) of it
describe('W3C wheel actions', () => {
  it('moves the pointer to the position in the window and scrolls', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildWheelActions({type: 'scroll', x: 20, y: 30, deltaX: 0, deltaY: 120}));
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 120 80', 'input.scroll 0 120']);
  });

  it('counts from the center of an element', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const element = {'element-6066-11e4-a52e-4f735466cecf': driver.elements.register(createRef('/button'))};
    await driver.performActions(
      buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: -5, deltaY: 40, origin: element}),
    );
    // window (100, 50) + element (10, 20) + half of 40x20
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 130 80', 'input.scroll -5 40']);
  });

  it('leaves the pointer where the scroll went, for a later pointer move', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildWheelActions({type: 'scroll', x: 10, y: 10, deltaX: 0, deltaY: 1}));
    await driver.performActions(buildMouseActions({type: 'pointerMove', x: 1, y: 1, origin: 'pointer'}));
    assert.equal(getInputRequests(helper).at(-1), 'input.pointerMove 111 61');
  });

  it('scrolls over the duration in steps that add up to the delta', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const started = Date.now();
    await driver.performActions(
      buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: 30, deltaY: 160, duration: 160}),
    );
    assert.ok(Date.now() - started >= 150);
    const scrolls = getInputRequests(helper)
      .filter((r) => r.startsWith('input.scroll'))
      .map((r) => r.split(' ').slice(1).map(Number));
    assert.ok(scrolls.length >= 4, `${scrolls.length} steps`);
    const sum = scrolls.reduce(([x, y], [dx, dy]) => [x + dx, y + dy], [0, 0]);
    assert.ok(Math.abs(sum[0] - 30) < 1e-9 && Math.abs(sum[1] - 160) < 1e-9, `scrolled ${sum}`);
    assert.ok(
      scrolls.every(([, dy]) => dy > 0),
      'a step went back',
    );
  });

  it('does not scroll when there is nothing to scroll by', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 0}));
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 100 50']);
  });

  it('runs a scroll that takes time together with a pause of the same tick', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const started = Date.now();
    await driver.performActions([
      ...buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 50, duration: 80}),
      {type: 'none', id: 'n', actions: [{type: 'pause', duration: 80}]},
    ] as ActionSequence[]);
    assert.ok(Date.now() - started < 160);
  });

  it('fails at once when the position is outside the screen', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () =>
        await driver.performActions(buildWheelActions({type: 'scroll', x: 5000, y: 0, deltaX: 0, deltaY: 10})),
      (e: Error) => e instanceof errors.MoveTargetOutOfBoundsError,
    );
    assert.ok(!helper.requests.some((r) => r.startsWith('input.scroll')));
  });

  it('refuses malformed scrolls before it moves anything', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const valid = {type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 1};
    for (const action of [
      {...valid, x: '1'},
      {...valid, y: null},
      {...valid, deltaX: Number.POSITIVE_INFINITY},
      {...valid, deltaY: undefined},
      {...valid, deltaY: 2_000_000},
      {...valid, duration: -1},
      {...valid, origin: 'pointer'},
      {...valid, origin: 'screen'},
      {...valid, origin: {}},
      {type: 'pointerMove', x: 0, y: 0},
    ]) {
      await assert.rejects(
        async () => await driver.performActions(buildWheelActions(action)),
        (e: Error) => e instanceof errors.InvalidArgumentError,
        JSON.stringify(action),
      );
    }
    assert.deepEqual(helper.requests, []);
  });

  it('accepts one wheel, and one pointer next to it', async () => {
    const driver = createDriver(createHelper());
    const wheel = (id: string) => ({type: 'wheel', id, actions: []});
    await assert.rejects(
      async () => await driver.performActions([wheel('a'), wheel('b')] as ActionSequence[]),
      (e: Error) => e instanceof errors.UnsupportedOperationError && /one wheel/.test(e.message),
    );
    await driver.performActions([wheel('a'), ...buildMouseActions()] as ActionSequence[]);
  });

  it('counts the duration of a scroll in the limit of the total time', async () => {
    const driver = createDriver(createHelper());
    const slow = {type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 1, duration: 300_000};
    await assert.rejects(async () => await driver.performActions(buildWheelActions(slow, slow, slow)), /add up to/);
  });

  it('is unsupported on a helper that cannot scroll', async () => {
    const helper = createHelper();
    helper.protocol = POINTER_PROTOCOL;
    await assert.rejects(
      async () =>
        await createDriver(helper).performActions(
          buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 5}),
        ),
      (e: Error) => e instanceof errors.UnsupportedOperationError,
    );
  });

  it('reports a session without input as unsupported', async () => {
    const helper = new FakeHelper(new HelperRequestError('no channel', ERROR_UNAVAILABLE));
    await assert.rejects(
      async () =>
        await createDriver(helper).performActions(
          buildWheelActions({type: 'scroll', x: 0, y: 0, deltaX: 0, deltaY: 5}),
        ),
      (e: Error) => e instanceof errors.UnsupportedOperationError,
    );
  });
});

describe('linux: scroll', () => {
  it('scrolls the window at a position', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.execute('linux: scroll', [{x: 10, y: 20, deltaY: 100}]);
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 110 70', 'input.scroll 0 100']);
  });

  it('scrolls at an element', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const elementId = driver.elements.register(createRef('/button'));
    await driver.execute('linux: scroll', [{elementId, deltaX: 7}]);
    assert.deepEqual(getInputRequests(helper), ['input.pointerMove 130 80', 'input.scroll 7 0']);
  });
});
