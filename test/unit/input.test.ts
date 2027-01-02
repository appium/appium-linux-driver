import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {withTimeout} from 'asyncbox';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {HelperInput} from '../../lib/helper/input.js';
import {HelperManager} from '../../lib/helper/manager.js';
import {ERROR_UNAVAILABLE, INPUT_PROTOCOL} from '../../lib/helper/protocol.js';
import {FakeHelper, createHelperManager, createIdleHelperManager} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, createRef} from '../helpers/fake-transport.js';
import type {FakeNode} from '../helpers/fake-transport.js';

function createDriver(helper: FakeHelper, nodes: FakeNode[] = APP): LinuxDriver {
  const fake = new FakeTransport(nodes);
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  driver.helper = createHelperManager(helper);
  return driver;
}

const APP: FakeNode[] = [
  {path: '/root', role: ROLE.application, children: ['/field', '/stubborn']},
  {path: '/field', role: ROLE.text, text: 'ab', interfaces: ['Text', 'EditableText']},
  // No text interface: AT-SPI cannot set its text
  {path: '/stubborn', role: ROLE.label, name: 'plain'},
];

const buildKeyActions = (...actions: object[]) => [{type: 'key', id: 'keyboard', actions}] as ActionSequence[];

describe('keyboard input through the helper', () => {
  it('types runs of text and presses the special keys of Send Keys', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).typeText('ab\uE007c');
    assert.deepEqual(helper.requests, ['input.type ab', 'input.key 96 true', 'input.key 96 false', 'input.type c']);
  });

  it('holds a modifier until the NULL key and releases it at the end', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).typeText('\uE009a\uE000b\uE008c');
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.type a',
      'input.key 29 false',
      'input.type b',
      'input.key 42 true',
      'input.type c',
      'input.key 42 false',
    ]);
  });

  it('leaves a modifier held that an earlier call pressed', async () => {
    const helper = new FakeHelper();
    const input = new HelperInput(helper);
    await input.pressKey('\uE008', true);
    await input.typeText('\uE008a');
    assert.ok(!helper.requests.includes('input.key 42 false'));
  });

  it('reports a missing compositor channel as an unsupported operation', async () => {
    const helper = new FakeHelper(new HelperRequestError('no way to inject input', ERROR_UNAVAILABLE));
    await assert.rejects(async () => await new HelperInput(helper).typeText('a'), /no way to inject input/);
  });

  it('rejects a special key that it does not know', async () => {
    await assert.rejects(async () => await new HelperInput(new FakeHelper()).pressKey('\uE001', true), /U\+E001/);
  });

  it('checks every key before it types anything', async () => {
    const helper = new FakeHelper();
    await assert.rejects(async () => await new HelperInput(helper).typeText('abc\uE001def'), /U\+E001/);
    assert.deepEqual(helper.requests, []);
  });

  it('types a long text in chunks', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).typeText('x'.repeat(4500));
    assert.deepEqual(
      helper.requests.map((r) => r.length),
      [
        `input.type ${'x'.repeat(2000)}`.length,
        `input.type ${'x'.repeat(2000)}`.length,
        `input.type ${'x'.repeat(500)}`.length,
      ],
    );
  });

  it('maps the Semicolon and Equals keys of W3C', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).pressKey('\uE018', true);
    await new HelperInput(helper).pressKey('\uE019', true);
    assert.deepEqual(helper.requests, ['input.key 39 true', 'input.key 13 true']);
  });
});

describe('W3C actions', () => {
  it('runs the key actions of all sequences tick by tick', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.performActions([
      {
        type: 'key',
        id: 'k1',
        actions: [
          {type: 'keyDown', value: 'a'},
          {type: 'keyUp', value: 'a'},
        ],
      },
      {type: 'key', id: 'k2', actions: [{type: 'keyDown', value: '\uE008'}]},
    ] as ActionSequence[]);
    assert.deepEqual(helper.requests, ['input.key a true', 'input.key 42 true', 'input.key a false']);
  });

  it('waits for the longest pause of a tick', async () => {
    const driver = createDriver(new FakeHelper());
    const started = Date.now();
    await driver.performActions([
      {type: 'none', id: 'n', actions: [{type: 'pause', duration: 80}]},
      ...buildKeyActions({type: 'pause', duration: 10}),
    ]);
    assert.ok(Date.now() - started >= 70);
  });

  it('does not need the helper for pauses', async () => {
    const driver = createDriver(new FakeHelper());
    driver.helper = createIdleHelperManager();
    await driver.performActions([{type: 'none', id: 'n', actions: [{type: 'pause', duration: 0}]}]);
  });

  it('rejects a malformed wheel before it runs anything', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () =>
        await driver.performActions([
          ...buildKeyActions({type: 'keyDown', value: 'a'}),
          {
            type: 'wheel',
            id: 'w',
            actions: [{type: 'scroll', x: 0, y: 0, deltaX: 'a', deltaY: 1}],
          } as unknown as ActionSequence,
        ]),
      /number deltaX/,
    );
    assert.deepEqual(helper.requests, []);
  });

  it('rejects malformed actions', async () => {
    const driver = createDriver(new FakeHelper());
    for (const action of [
      {type: 'keyDown', value: 'ab'},
      {type: 'keyDown'},
      {type: 'pause', duration: -1},
      {type: 'pointerDown', button: 0},
    ]) {
      await assert.rejects(
        async () => await driver.performActions(buildKeyActions(action)),
        /one character|pause|Unknown action/,
      );
    }
  });

  it('rejects malformed sequences with an invalid argument error instead of crashing', async () => {
    const driver = createDriver(new FakeHelper());
    for (const actions of [
      [null],
      [{type: 'key', id: 'k'}],
      [{type: 'key', actions: []}],
      [{type: 'key', id: 'k', actions: [null]}],
      'x',
    ]) {
      await assert.rejects(
        async () => await driver.performActions(actions as unknown as ActionSequence[]),
        (e: Error) => e.name === 'InvalidArgumentError',
        JSON.stringify(actions),
      );
    }
  });

  it('checks the keys of all ticks before it presses one', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () =>
        await driver.performActions(
          buildKeyActions({type: 'keyDown', value: '\uE009'}, {type: 'keyDown', value: '\uE001'}),
        ),
      /U\+E001/,
    );
    assert.deepEqual(helper.requests, []);
  });

  it('releases the pressed keys when a run fails', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    // The second request fails once, as a helper that lost its connection would
    const request = helper.request.bind(helper);
    let calls = 0;
    helper.request = async (method: string, params?: Record<string, unknown>) => {
      if (method !== 'version' && ++calls === 2) {
        throw new Error('gone');
      }
      return await request(method, params);
    };
    await assert.rejects(
      async () =>
        await driver.performActions(buildKeyActions({type: 'keyDown', value: '\uE009'}, {type: 'keyDown', value: 'a'})),
      /gone/,
    );
    assert.equal(helper.requests.at(-1), 'input.key 29 false');
  });

  it('releases only the keys of the failed run, not those that an earlier call holds', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.performActions(buildKeyActions({type: 'keyDown', value: '\uE008'}));
    await assert.rejects(
      async () =>
        await driver.performActions(buildKeyActions({type: 'keyDown', value: 'a'}, {type: 'keyDown', value: '\uE001'})),
      /U\+E001/,
    );
    // The unknown key is found before anything runs, so nothing of the second call was pressed or released
    assert.deepEqual(helper.requests, ['input.key 42 true']);
  });

  it('refuses pauses and sequences that would block the session', async () => {
    const driver = createDriver(new FakeHelper());
    await assert.rejects(
      async () => await driver.performActions(buildKeyActions({type: 'pause', duration: 2_000_000_000})),
      /not an integer from 0 to/,
    );
    await assert.rejects(
      async () =>
        await driver.performActions(
          buildKeyActions(...Array.from({length: 3}, () => ({type: 'pause', duration: 250_000}))),
        ),
      /pauses add up/,
    );
    await assert.rejects(
      async () =>
        await driver.performActions(buildKeyActions(...Array.from({length: 10_001}, () => ({type: 'pause'})))),
      /At most 10000 actions/,
    );
  });

  it('releases the held keys, and only if the helper runs', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.releaseActions();
    assert.deepEqual(helper.requests, []);
    await driver.performActions(buildKeyActions({type: 'keyDown', value: 'a'}));
    await driver.releaseActions();
    assert.deepEqual(helper.requests, ['input.key a true', 'input.release']);
  });
});

describe('typing instead of AT-SPI', () => {
  it('types into an element that refuses AT-SPI text updates', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.setValue('cd', driver.elements.register(createRef('/stubborn')));
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key 107 true',
      'input.key 107 false',
      'input.key 29 false',
      'input.type cd',
    ]);
  });

  it('clears such an element with Select All and Backspace', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.clear(driver.elements.register(createRef('/stubborn')));
    // The letter is a character, so that another keyboard layout is refused instead of pressing another key
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key a true',
      'input.key a false',
      'input.key 29 false',
      'input.key 14 true',
      'input.key 14 false',
    ]);
  });

  it('keeps using AT-SPI where it works', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    const id = driver.elements.register(createRef('/field'));
    await driver.setValue('cd', id);
    assert.equal(await driver.getText(id), 'abcd');
    assert.deepEqual(helper.requests, []);
  });

  it('types text with special keys even where AT-SPI works', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.setValue('x\uE007', driver.elements.register(createRef('/field')));
    assert.ok(helper.requests.includes('input.type x'));
    assert.ok(helper.requests.includes('input.key 96 true'));
  });

  it('appends text where the element has the focus, and refuses an element that cannot take it', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper, [
      {path: '/root', role: ROLE.application, children: ['/stubborn', '/unfocusable']},
      {path: '/stubborn', role: ROLE.label, name: 'plain'},
      {path: '/unfocusable', role: ROLE.label, name: 'plain', refusesFocus: true},
    ]);
    await assert.rejects(
      async () => await driver.clear(driver.elements.register(createRef('/unfocusable'))),
      /cannot take the keyboard focus/,
    );
    await assert.rejects(
      async () => await driver.setValue('x\uE007', driver.elements.register(createRef('/unfocusable'))),
      /cannot take the keyboard focus/,
    );
    assert.deepEqual(helper.requests, []);
  });

  it('explains what is missing when the helper cannot type', async () => {
    const helper = new FakeHelper(new HelperRequestError('no way to inject input', ERROR_UNAVAILABLE));
    const driver = createDriver(helper);
    await assert.rejects(
      async () => await driver.setValue('x', driver.elements.register(createRef('/stubborn'))),
      /refuses AT-SPI text updates.*no way to inject input/s,
    );
  });
});

describe('the helper of a session', () => {
  it('starts when it is needed, again after it died, and stops with the session', async () => {
    const helpers: FakeHelper[] = [];
    const manager = new HelperManager(() => {
      helpers.push(new FakeHelper());
      return helpers.at(-1)!;
    });
    assert.equal(helpers.length, 0);
    await manager.pressKey('a', true);
    await manager.pressKey('a', false);
    assert.equal(helpers.length, 1);
    helpers[0].running = false;
    await manager.pressKey('b', true);
    assert.equal(helpers.length, 2);
    await manager.stop();
    assert.deepEqual(helpers[1].requests, ['input.key b true', 'input.release']);
    assert.equal(helpers[1].running, false);
  });

  it('refuses a helper that speaks an older protocol', async () => {
    const old = new FakeHelper();
    old.protocol = 1;
    await assert.rejects(
      async () => await createHelperManager(old).pressKey('a', true),
      /protocol 1.*update the helper/,
    );
  });

  it('keeps a helper that is older than a feature for the features that it has, and does not start another', async () => {
    const old = new FakeHelper();
    old.protocol = INPUT_PROTOCOL;
    let launches = 0;
    const manager = new HelperManager(() => {
      launches++;
      return old;
    });
    await manager.pressKey('a', true);
    for (let i = 0; i < 3; i++) {
      await assert.rejects(async () => await manager.listWindows(1), /protocol 2.*needs 3/);
    }
    await manager.pressKey('a', false);
    assert.equal(launches, 1);
    assert.equal(old.running, true);
  });

  it('does not wait for a helper that cannot release the keys when it stops', async () => {
    const helper = new FakeHelper();
    const manager = createHelperManager(helper, 30);
    await manager.pressKey('a', true);
    helper.delayMs = 5000;
    await withTimeout(manager.stop(), 1000);
    assert.equal(helper.running, false);
  });

  it('starts only one helper when commands run concurrently before it is up', async () => {
    let releaseVersion!: () => void;
    let launches = 0;
    const helper = new FakeHelper();
    const originalRequest = helper.request.bind(helper);
    helper.request = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === 'version') {
        await new Promise<void>((resolve) => {
          releaseVersion = resolve;
        });
      }
      return await originalRequest<T>(method, params);
    };
    const manager = new HelperManager(() => {
      launches++;
      return helper;
    });

    const first = manager.pressKey('a', true);
    const second = manager.pressKey('b', true);
    assert.equal(launches, 1);

    releaseVersion();
    await Promise.all([first, second]);

    assert.equal(launches, 1);
    assert.equal(helper.running, true);
    await manager.stop();
    assert.equal(helper.running, false);
  });

  it('stops a helper that finishes starting after stop() and rejects the pending caller', async () => {
    let releaseVersion!: () => void;
    let versionStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      versionStarted = resolve;
    });
    const helper = new FakeHelper();
    const originalRequest = helper.request.bind(helper);
    helper.request = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === 'version') {
        versionStarted();
        await new Promise<void>((resolve) => {
          releaseVersion = resolve;
        });
      }
      return await originalRequest<T>(method, params);
    };
    let stops = 0;
    const originalStop = helper.stop.bind(helper);
    helper.stop = async () => {
      stops++;
      await originalStop();
    };
    const manager = new HelperManager(() => helper);

    const press = manager.pressKey('a', true);
    await startedPromise;
    const stop = manager.stop();
    let stopSettled = false;
    void stop.then(() => {
      stopSettled = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(stopSettled, false);
    assert.equal(stops, 1);

    releaseVersion();
    await assert.rejects(
      press,
      (err: Error) => err.name === 'NoSuchDriverError' && /stopped while starting/.test(err.message),
    );
    await stop;
    assert.equal(helper.running, false);
    assert.equal(stops, 1);
  });

  it('rejects a pending version handshake with NoSuchDriverError without stopping twice when stop() rejects it', async () => {
    let rejectVersion!: (err: Error) => void;
    let versionStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      versionStarted = resolve;
    });
    const helper = new FakeHelper();
    const originalRequest = helper.request.bind(helper);
    helper.request = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
      if (method === 'version') {
        versionStarted();
        await new Promise<void>((_resolve, reject) => {
          rejectVersion = reject;
        });
      }
      return await originalRequest<T>(method, params);
    };
    let stops = 0;
    const originalStop = helper.stop.bind(helper);
    helper.stop = async () => {
      stops++;
      await originalStop();
      rejectVersion(new Error('helper terminated'));
    };
    const manager = new HelperManager(() => helper);

    const press = manager.pressKey('a', true);
    await startedPromise;
    await manager.stop();
    await assert.rejects(
      press,
      (err: Error) => err.name === 'NoSuchDriverError' && /stopped while starting/.test(err.message),
    );
    assert.equal(stops, 1);
  });

  it('refuses to launch a new helper after stop() has completed', async () => {
    let launches = 0;
    const helper = new FakeHelper();
    const manager = new HelperManager(() => {
      launches++;
      return helper;
    });

    await manager.pressKey('a', true);
    await manager.stop();
    assert.equal(launches, 1);

    await assert.rejects(
      manager.pressKey('a', false),
      (err: Error) => err.name === 'NoSuchDriverError' && /terminated/.test(err.message),
    );
    assert.equal(launches, 1);
  });

  it('clears failed startup state and stops the failed helper so the next call retries', async () => {
    const failing = new FakeHelper();
    failing.request = async (method: string) => {
      if (method === 'version') {
        throw new HelperRequestError('boom', ERROR_UNAVAILABLE);
      }
      throw new Error(`unexpected ${method}`);
    };
    let failingStops = 0;
    const origFailStop = failing.stop.bind(failing);
    failing.stop = async () => {
      failingStops++;
      await origFailStop();
    };
    const healthy = new FakeHelper();
    let launches = 0;
    const manager = new HelperManager(() => (++launches === 1 ? failing : healthy));

    await assert.rejects(manager.pressKey('a', true), /boom/);
    assert.equal(failing.running, false);
    assert.equal(failingStops, 1);

    await manager.pressKey('b', true);
    assert.equal(launches, 2);
    assert.equal(healthy.running, true);
    await manager.stop();
  });
});
