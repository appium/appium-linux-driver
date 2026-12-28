import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ActionSequence} from '@appium/types';
import {withTimeout} from 'asyncbox';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {HelperInput} from '../../lib/helper/input.js';
import {HelperManager} from '../../lib/helper/manager.js';
import {ERROR_INVALID_PARAMS, ERROR_UNAVAILABLE, INPUT_PROTOCOL} from '../../lib/helper/protocol.js';
import {FakeHelper, createHelperManager, createIdleHelperManager} from '../helpers/fake-helper.js';
import {FakeTransport, ROLE, STATE, createRef} from '../helpers/fake-transport.js';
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

function createFocusedDriver(helper: FakeHelper, field: FakeNode, active = true): LinuxDriver {
  field.stateBits = [STATE.focused];
  return createDriver(helper, [
    {path: '/root', role: ROLE.application, children: ['/frame']},
    {path: '/frame', role: ROLE.frame, stateBits: active ? [STATE.active] : [], children: [field.path]},
    field,
  ]);
}

function createUnreadableField(helper: FakeHelper) {
  const field = {path: '/field', role: ROLE.text, text: 'abc', interfaces: ['Text', 'EditableText']};
  const driver = createFocusedDriver(helper, field);
  driver.atspi!.getText = async () => {
    throw new Error('read failed');
  };
  return {driver, field, id: driver.elements.register(createRef(field.path))};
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
    const driver = createFocusedDriver(helper, {path: '/stubborn', role: ROLE.label});
    await driver.setValue('cd', driver.elements.register(createRef('/stubborn')));
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key 107 true',
      'input.key 107 false',
      'input.key 29 false',
      'input.type cd',
    ]);
  });

  it('appends with the helper without reading or writing back a password mask', async () => {
    const helper = new FakeHelper();
    const field = {path: '/masked', role: ROLE.passwordText, text: '●●●', interfaces: ['Text', 'EditableText']};
    const driver = createFocusedDriver(helper, field);
    let reads = 0;
    driver.atspi!.getText = async () => {
      reads++;
      return field.text;
    };

    await driver.setValue('Z', driver.elements.register(createRef(field.path)));
    assert.equal(field.text, '●●●');
    assert.equal(reads, 0);
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key 107 true',
      'input.key 107 false',
      'input.key 29 false',
      'input.type Z',
    ]);
  });

  it('fills an empty password field even when GTK does not support GrabFocus', async () => {
    const helper = new FakeHelper();
    const field = {path: '/empty', role: ROLE.passwordText, text: '', interfaces: ['Text', 'EditableText']};
    const driver = createDriver(helper, [field]);
    driver.atspi!.grabFocus = async () => {
      throw new Error('org.freedesktop.DBus.Error.NotSupported');
    };
    await driver.setValue('é', driver.elements.register(createRef(field.path)));
    assert.equal(field.text, 'é');
    assert.deepEqual(helper.requests, []);
  });

  for (const [focused, active] of [
    [true, true],
    [false, true],
    [true, false],
  ]) {
    it(`checks field focus (${focused}) and window activation (${active}) when GTK cannot grab focus`, async () => {
      const helper = new FakeHelper();
      const field = {
        path: '/masked',
        role: ROLE.passwordText,
        text: '',
        stateBits: focused ? [STATE.focused] : [],
      };
      const driver = createDriver(helper, [
        {path: '/root', role: ROLE.application, children: ['/frame']},
        {path: '/frame', role: ROLE.frame, stateBits: active ? [STATE.active] : [], children: [field.path]},
        field,
      ]);
      driver.atspi!.grabFocus = async () => {
        throw new Error('org.freedesktop.DBus.Error.NotSupported');
      };
      const id = driver.elements.register(createRef(field.path));
      await driver.setValue('abc', id);
      if (focused && active) {
        await driver.setValue('Z', id);
        assert.equal(helper.requests.at(-1), 'input.type Z');
      } else {
        await assert.rejects(driver.setValue('Z', id), /cannot take the keyboard focus/);
        assert.deepEqual(helper.requests, []);
      }
      assert.equal(field.text, 'abc');
    });
  }

  for (const [item, view, toolkitName] of [
    ['tableCell', 'table', 'Chromium'],
    ['listItem', 'list', 'gtk'],
    ['treeItem', 'tree', 'Chromium'],
  ] as const) {
    it(`allows the focused ${toolkitName} ${item} without focus on its ${view}`, async () => {
      const helper = new FakeHelper();
      const driver = createDriver(helper, [
        {path: '/root', role: ROLE.application, toolkitName, children: ['/top']},
        {path: '/top', role: ROLE.frame, stateBits: [STATE.active], children: ['/view']},
        {path: '/view', role: ROLE[view], children: ['/item']},
        {path: '/item', role: ROLE[item], stateBits: [STATE.focused]},
      ]);
      const id = driver.elements.register(createRef('/item'));
      await driver.setValue('\uE007', id);
      assert.deepEqual(helper.requests.slice(-2), ['input.key 96 true', 'input.key 96 false']);
      await driver.clear(id);
      assert.equal(helper.requests.at(-1), 'input.key 14 false');
    });

    it(`never sends navigation keys to a current Qt ${item}, even with focus on the ${view}`, async () => {
      const helper = new FakeHelper();
      const container: FakeNode = {path: '/view', role: ROLE[view], children: ['/item']};
      const driver = createDriver(helper, [
        {path: '/root', role: ROLE.application, toolkitName: 'Qt', children: ['/top']},
        {path: '/top', role: ROLE.frame, stateBits: [STATE.active], children: ['/view', '/edit']},
        {path: '/edit', role: ROLE.text, stateBits: [STATE.focused]},
        container,
        {path: '/item', role: ROLE[item], stateBits: [STATE.focused], refusesFocus: true},
      ]);
      const id = driver.elements.register(createRef('/item'));
      await assert.rejects(driver.clear(id), /cannot take the keyboard focus/);
      container.stateBits = [STATE.focused];
      await assert.rejects(driver.setValue('Z', id), /cannot take the keyboard focus/);
      await assert.rejects(driver.setValue('\uE007', id), /cannot take the keyboard focus/);
      assert.deepEqual(helper.requests, []);
    });
  }

  it('does not type into an unfocused GTK row when its child has focus', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper, [
      {path: '/root', role: ROLE.application, children: ['/frame']},
      {path: '/frame', role: ROLE.frame, stateBits: [STATE.active], children: ['/row']},
      {path: '/row', role: ROLE.listItem, interfaces: ['Text', 'EditableText'], text: '●', children: ['/child']},
      {path: '/child', role: ROLE.text, stateBits: [STATE.focused]},
    ]);
    const id = driver.elements.register(createRef('/row'));
    await assert.rejects(driver.setValue('Z', id), /cannot take the keyboard focus/);
    assert.deepEqual(helper.requests, []);
  });

  it('waits for asynchronous focus under an active filler and rejects it once minimized', async () => {
    const helper = new FakeHelper();
    const top: FakeNode = {path: '/top', role: ROLE.filler, stateBits: [STATE.active], children: ['/field']};
    const field: FakeNode = {path: '/field', role: ROLE.label};
    const driver = createDriver(helper, [{path: '/root', role: ROLE.application, children: ['/top']}, top, field]);
    const atspi = driver.atspi!;
    const check = atspi.hasKeyboardFocus.bind(atspi);
    let attempts = 0;
    atspi.hasKeyboardFocus = async (app, ref) => {
      if (++attempts === 2) {
        field.stateBits = [STATE.focused];
      }
      return await check(app, ref);
    };
    const id = driver.elements.register(createRef('/field'));
    await driver.setValue('Z', id);
    assert.equal(attempts, 2);
    assert.equal(helper.requests.at(-1), 'input.type Z');
    const count = helper.requests.length;
    top.stateBits = [STATE.active, STATE.iconified];
    await assert.rejects(driver.clear(id), /cannot take the keyboard focus/);
    assert.equal(helper.requests.length, count);
  });

  it('refuses to type or clear in a background window even when GrabFocus succeeds', async () => {
    const helper = new FakeHelper();
    const field = {path: '/stubborn', role: ROLE.label};
    const driver = createFocusedDriver(helper, field, false);
    const id = driver.elements.register(createRef(field.path));
    await assert.rejects(driver.setValue('Z', id), /cannot take the keyboard focus/);
    await assert.rejects(driver.clear(id), /cannot take the keyboard focus/);
    assert.deepEqual(helper.requests, []);
  });

  it('never types into another window when a nonempty password field refuses focus', async () => {
    const helper = new FakeHelper();
    const field = {path: '/masked', role: ROLE.passwordText, text: '●', refusesFocus: true};
    const driver = createDriver(helper, [field]);
    await assert.rejects(
      driver.setValue('Z', driver.elements.register(createRef(field.path))),
      /cannot take the keyboard focus/,
    );
    assert.equal(field.text, '●');
    assert.deepEqual(helper.requests, []);
  });

  for (const [role, mask] of [
    [ROLE.text, '●'],
    [ROLE.listItem, '•••'],
    [ROLE.text, '***'],
  ] as const) {
    it(`does not write back a mask of ${mask} for role ${role}`, async () => {
      const helper = new FakeHelper();
      const field = {path: '/masked', role, text: mask, interfaces: ['Text', 'EditableText']};
      const driver = createFocusedDriver(helper, field);
      await driver.setValue('Z', driver.elements.register(createRef(field.path)));
      assert.equal(field.text, mask);
      assert.equal(helper.requests.at(-1), 'input.type Z');
    });
  }

  it('redacts the unsupported character but keeps the keyboard layout advice', async () => {
    const advice =
      "the keyboard layout is 'de' and characters are supported only on 'us'; send key codes with input.key";
    const helper = new FakeHelper();
    const request = helper.request.bind(helper);
    helper.request = async <T>(method: string, params?: Record<string, unknown>) => {
      if (method === 'input.type') {
        throw new HelperRequestError(`cannot type 'é': ${advice}`, ERROR_INVALID_PARAMS);
      }
      return await request<T>(method, params);
    };
    const field = {path: '/masked', role: ROLE.passwordText, text: '●'};
    const driver = createFocusedDriver(helper, field);
    await assert.rejects(driver.setValue('é', driver.elements.register(createRef(field.path))), {
      name: 'InvalidArgumentError',
      message: `cannot type '…': ${advice} (helper error ${ERROR_INVALID_PARAMS})`,
    });
  });

  for (const text of ['abc', '']) {
    it(`reads "${text}" when CharacterCount is unsupported`, async () => {
      const fake = new FakeTransport([]);
      const calls: string[] = [];
      fake.call = async <T>(_dest: string, _path: string, _iface: string, member: string): Promise<T> => {
        calls.push(member);
        if (member === 'GetText') {
          return text as T;
        }
        throw new Error('org.freedesktop.DBus.Error.NotSupported');
      };
      const session = new AtspiSession(fake, fake);
      assert.equal(await session.getText(createRef('/field')), text);
      assert.deepEqual(calls, text ? ['GetText'] : ['GetText', 'Get']);
    });
  }

  it('does not retry an empty password read with an explicit end offset', async () => {
    const field = {path: '/masked', role: ROLE.passwordText, text: 'abc', interfaces: ['Text']};
    const driver = createDriver(new FakeHelper(), [field]);
    const id = driver.elements.register(createRef(field.path));
    assert.equal(await driver.getText(id), '');
    assert.equal(await driver.getAttribute('text', id), '');
  });

  it('reads and appends to a GTK entry that clamps negative end offsets to zero', async () => {
    const helper = new FakeHelper();
    const field = {path: '/field', role: ROLE.text, text: 'a😀b', interfaces: ['Text', 'EditableText']};
    const driver = createDriver(helper, [field]);
    const id = driver.elements.register(createRef(field.path));
    assert.equal(await driver.getText(id), 'a😀b');
    await driver.setValue('Z', id);
    assert.equal(field.text, 'a😀bZ');
    assert.deepEqual(helper.requests, []);
  });

  it('types at the end without replacing a writable field when reading its text fails', async () => {
    const helper = new FakeHelper();
    const {driver, field, id} = createUnreadableField(helper);
    await driver.setValue('Z', id);
    // The fake helper records keystrokes without applying them to the field.
    assert.equal(field.text, 'abc');
    assert.deepEqual(helper.requests, [
      'input.key 29 true',
      'input.key 107 true',
      'input.key 107 false',
      'input.key 29 false',
      'input.type Z',
    ]);
  });

  it('does not treat a short read as an empty field', async () => {
    const helper = new FakeHelper();
    const {driver, field, id} = createUnreadableField(helper);
    driver.atspi!.getText = async () => '';
    await driver.setValue('Z', id);
    assert.equal(field.text, 'abc');
    assert.equal(helper.requests.at(-1), 'input.type Z');
  });

  it('leaves the field intact when neither reading nor typing is possible', async () => {
    const helper = new FakeHelper(new HelperRequestError('no input', ERROR_UNAVAILABLE));
    const {driver, field, id} = createUnreadableField(helper);
    await assert.rejects(driver.setValue('Z', id), /cannot safely update.*no input/s);
    assert.equal(field.text, 'abc');
  });

  it('clears such an element with Select All and Backspace', async () => {
    const helper = new FakeHelper();
    const driver = createFocusedDriver(helper, {path: '/stubborn', role: ROLE.label});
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

  it('uses AT-SPI when the field is empty and readable', async () => {
    const helper = new FakeHelper();
    const driver = createDriver(helper, [
      {path: '/empty', role: ROLE.text, text: '', interfaces: ['Text', 'EditableText']},
    ]);
    const id = driver.elements.register(createRef('/empty'));
    await driver.setValue('Z', id);
    assert.equal(await driver.getText(id), 'Z');
    assert.deepEqual(helper.requests, []);
  });

  it('types text with special keys even where AT-SPI works', async () => {
    const helper = new FakeHelper();
    const driver = createFocusedDriver(helper, {path: '/field', role: ROLE.text, text: 'ab'});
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
    const driver = createFocusedDriver(helper, {path: '/stubborn', role: ROLE.label});
    await assert.rejects(
      async () => await driver.setValue('x', driver.elements.register(createRef('/stubborn'))),
      /cannot safely update.*no way to inject input/s,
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
});
