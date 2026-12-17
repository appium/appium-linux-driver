import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {HelperInput} from '../../lib/helper/input.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {FakeHelper} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, createRef} from '../helpers/fake-transport.js';

function createDriver(helper: FakeHelper, nodes = APP): LinuxDriver {
  const fake = new FakeTransport(nodes);
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  driver.helper = helper;
  return driver;
}

const APP = [
  {path: '/root', role: ROLE.application, children: ['/field', '/stubborn']},
  {path: '/field', role: ROLE.text, text: 'ab', interfaces: ['Text', 'EditableText']},
  // No text interface: AT-SPI cannot set its text
  {path: '/stubborn', role: ROLE.label, name: 'plain'},
];

const keyActions = (...actions: object[]) => [{type: 'key', id: 'keyboard', actions}] as ActionSequence[];

describe('keyboard input through the helper', () => {
  it('types runs of text and presses the special keys of Send Keys', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).typeText('abc');
    assert.deepEqual(helper.requests, ['input.type ab', 'input.key 28 true', 'input.key 28 false', 'input.type c']);
  });

  it('holds a modifier until the NULL key and releases it at the end', async () => {
    const helper = new FakeHelper();
    await new HelperInput(helper).typeText('abc');
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key a true',
      'input.key a false',
      'input.key 29 false',
      'input.type b',
      'input.key 42 true',
      'input.key c true',
      'input.key c false',
      'input.key 42 false',
    ]);
  });

  it('reports a missing compositor channel as an unsupported operation', async () => {
    const helper = new FakeHelper(new HelperRequestError('no way to inject input', ERROR_UNAVAILABLE));
    await assert.rejects(async () => await new HelperInput(helper).typeText('a'), /no way to inject input/);
  });

  it('rejects a special key that it does not know', async () => {
    await assert.rejects(async () => await new HelperInput(new FakeHelper()).key('', true), /U\+E05A/);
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
      {type: 'key', id: 'k2', actions: [{type: 'keyDown', value: ''}]},
    ] as ActionSequence[]);
    assert.deepEqual(helper.requests, ['input.key a true', 'input.key 42 true', 'input.key a false']);
  });

  it('waits for the longest pause of a tick', async () => {
    const driver = createDriver(new FakeHelper());
    const started = Date.now();
    await driver.performActions([
      {type: 'none', id: 'n', actions: [{type: 'pause', duration: 80}]},
      ...keyActions({type: 'pause', duration: 10}),
    ]);
    assert.ok(Date.now() - started >= 70);
  });

  it('does not need the helper for pauses', async () => {
    const driver = createDriver(new FakeHelper());
    driver.helper = null;
    await driver.performActions([{type: 'none', id: 'n', actions: [{type: 'pause', duration: 0}]}]);
  });

  it('refuses the pointer and the wheel before it runs anything', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    for (const type of ['pointer', 'wheel']) {
      await assert.rejects(
        async () =>
          await driver.performActions([
            ...keyActions({type: 'keyDown', value: 'a'}),
            {type, id: 'p', actions: []} as unknown as ActionSequence,
          ]),
        /not supported yet/,
      );
    }
    assert.deepEqual(helper.requests, []);
  });

  it('rejects malformed actions', async () => {
    const driver = createDriver(new FakeHelper());
    for (const action of [
      {type: 'keyDown', value: 'ab'},
      {type: 'keyDown'},
      {type: 'pause', duration: -1},
      {type: 'pointerDown'},
    ]) {
      await assert.rejects(
        async () => await driver.performActions(keyActions(action)),
        /one character|pause|Unknown action/,
      );
    }
  });

  it('releases the held keys, and only if the helper runs', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper);
    await driver.releaseActions();
    assert.deepEqual(helper.requests, ['input.release']);
    driver.helper = null;
    await driver.releaseActions();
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
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key 30 true',
      'input.key 30 false',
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
    await driver.setValue('x', driver.elements.register(createRef('/field')));
    assert.ok(helper.requests.includes('input.type x'));
    assert.ok(helper.requests.includes('input.key 28 true'));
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
