import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {FakeHelper, createHelperManager} from '../helpers/fake-helper.js';
import type {FakeNode} from '../helpers/fake-transport.js';
import {FakeTransport, ROLE, STATE, createRef} from '../helpers/fake-transport.js';

function createDriver(fake: FakeTransport): LinuxDriver {
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  // The real helper must not start in a unit test
  driver.helper = createHelperManager(new FakeHelper(new HelperRequestError('no input', ERROR_UNAVAILABLE)));
  return driver;
}

const createApp = () =>
  new FakeTransport([
    {path: '/root', role: ROLE.application, children: ['/field', '/label', '/button', '/dead-button']},
    {path: '/field', role: ROLE.text, text: 'ab', interfaces: ['Text', 'EditableText']},
    {path: '/label', role: ROLE.label, name: 'plain'},
    {path: '/button', role: ROLE.pushButton, actions: ['click']},
    {path: '/dead-button', role: ROLE.pushButton, actions: ['click'], failsActions: true},
  ]);

describe('element commands', () => {
  it('appends typed text to the existing content and clears it', async () => {
    const fake = createApp();
    const driver = createDriver(fake);
    const id = driver.elements.register(createRef('/field'));
    await driver.setValue('cd', id);
    assert.equal(await driver.getText(id), 'abcd');
    await driver.clear(id);
    assert.equal(await driver.getText(id), '');
  });

  it('reports an element without text support as unsupported', async () => {
    const driver = createDriver(createApp());
    await assert.rejects(
      async () => await driver.setValue('x', driver.elements.register(createRef('/label'))),
      /refuses AT-SPI text updates/,
    );
  });

  it('reports a vanished element as stale instead of unsupported', async () => {
    const driver = createDriver(createApp());
    await assert.rejects(
      async () => await driver.setValue('x', driver.elements.register(createRef('/gone'))),
      /no longer exists/,
    );
    await assert.rejects(
      async () => await driver.clear(driver.elements.register(createRef('/gone'))),
      /no longer exists/,
    );
  });

  it('clicks through the action, and reports an element without actions as unsupported', async () => {
    const driver = createDriver(createApp());
    await driver.click(driver.elements.register(createRef('/button')));
    await assert.rejects(
      async () => await driver.click(driver.elements.register(createRef('/label'))),
      /no AT-SPI action/,
    );
  });

  // Lists of GTK 4.24, the last one of GNOME Text Editor 51
  for (const [widget, actions] of [
    ['window', ['window.close', 'window.minimize', 'window.toggle-maximized', 'default.activate']],
    ['label', ['clipboard.copy', 'selection.delete', 'clipboard.paste', 'link.open', 'menu.popup']],
    ['list view row', ['listitem.scroll-to']],
    ['tree row without an arrow', ['listitem.toggle-expand', 'listitem.collapse', 'listitem.expand']],
    ['text view', ['buffer.delete-line', 'buffer.select-line', 'misc.insert-emoji', 'clipboard.copy']],
  ] as const) {
    it(`does not run a widget command of a GTK 4 ${widget} as a click`, async () => {
      const fake = new FakeTransport([{path: '/widget', actions: [...actions]}]);
      const driver = createDriver(fake);
      await assert.rejects(async () => await driver.click(driver.elements.register(createRef('/widget'))), {
        error: 'unknown method',
      });
      assert.ok(!fake.calls.includes('org.a11y.atspi.Action.DoAction'));
    });
  }

  it('toggles a GTK 4 tree expander, wherever GTK lists that action', async () => {
    const actions = ['listitem.collapse', 'listitem.expand', 'listitem.toggle-expand'];
    const fake = new FakeTransport([{path: '/expander', actions, stateBits: [STATE.expandable]}]);
    const {clickViaAction} = await import('../../lib/atspi/element-ops.js');
    assert.deepEqual(await clickViaAction(fake, createRef('/expander')), {
      action: 'listitem.toggle-expand',
      succeeded: true,
    });
  });

  it('starts the edit of a GTK 4 editable label, wherever GTK lists that action', async () => {
    const fake = new FakeTransport([{path: '/editable', actions: ['clipboard.copy', 'menu.popup', 'editing.start']}]);
    const {clickViaAction} = await import('../../lib/atspi/element-ops.js');
    assert.deepEqual(await clickViaAction(fake, createRef('/editable')), {action: 'editing.start', succeeded: true});
  });

  it('clicks through the first action that is no widget command if none has a known name', async () => {
    const fake = new FakeTransport([{path: '/switch', actions: ['menu.popup', 'toggle']}]);
    const {clickViaAction} = await import('../../lib/atspi/element-ops.js');
    assert.deepEqual(await clickViaAction(fake, createRef('/switch')), {action: 'toggle', succeeded: true});
  });

  it('reports a click whose action failed', async () => {
    const driver = createDriver(createApp());
    await assert.rejects(async () => await driver.click(driver.elements.register(createRef('/dead-button'))), {
      error: 'invalid element state',
      message: /action 'click' failed/,
    });
  });
});

describe('isGoneError', () => {
  it('recognises the failures of vanished objects', async () => {
    const {isGoneError} = await import('../../lib/atspi/element-ops.js');
    assert.ok(isGoneError(new Error('Name ":1.52" does not exist')));
    assert.ok(isGoneError(new Error('Connection closed before a reply was received')));
    assert.ok(isGoneError(Object.assign(new Error('x'), {dbusName: 'org.freedesktop.DBus.Error.NameHasNoOwner'})));
    assert.ok(!isGoneError(new Error('Invalid arguments')));
  });
});

describe('active element', () => {
  const TABLE_CELL = 56;
  const focus = (nodes: FakeNode[], focused: string[], active: string[] = []): FakeTransport =>
    new FakeTransport(
      nodes.map((node) => {
        const stateBits = [
          ...(focused.includes(node.path) ? [STATE.focused] : []),
          ...(active.includes(node.path) ? [1] : []),
        ];
        return stateBits.length ? {...node, stateBits} : node;
      }),
    );
  const createFocusApp = (focused: string[]) =>
    focus(
      [
        {path: '/root', role: ROLE.application, children: ['/frame']},
        {path: '/frame', role: ROLE.frame, children: ['/field', '/table']},
        {path: '/field', role: ROLE.text},
        {path: '/table', role: ROLE.panel, children: ['/cell']},
        {path: '/cell', role: TABLE_CELL},
      ],
      focused,
    );
  const createTwoWindows = (focused: string[], active: string[]) =>
    focus(
      [
        {path: '/root', role: ROLE.application, children: ['/a', '/b']},
        {path: '/a', role: ROLE.frame, children: ['/a-field']},
        {path: '/a-field', role: ROLE.text},
        {path: '/b', role: ROLE.frame, children: ['/b-field']},
        {path: '/b-field', role: ROLE.text},
      ],
      focused,
      active,
    );
  const activePath = async (driver: LinuxDriver) => driver.elements.resolve(((await driver.active()) as any).ELEMENT);

  it('returns the element that has the focus', async () => {
    assert.deepEqual(await activePath(createDriver(createFocusApp(['/field']))), createRef('/field'));
  });

  it('returns the innermost element when its ancestors are focused too', async () => {
    assert.deepEqual(await activePath(createDriver(createFocusApp(['/table', '/cell']))), createRef('/cell'));
  });

  it('ignores a table cell that is marked focused while its table is not', async () => {
    assert.deepEqual(await activePath(createDriver(createFocusApp(['/field', '/cell']))), createRef('/field'));
    await assert.rejects(
      async () => await createDriver(createFocusApp(['/cell'])).active(),
      /No element has the keyboard focus/,
    );
  });

  it('fails when nothing is focused', async () => {
    await assert.rejects(
      async () => await createDriver(createFocusApp([])).active(),
      /No element has the keyboard focus/,
    );
  });

  it('prefers the focused element of the active window, and else the first one', async () => {
    const both = ['/a-field', '/b-field'];
    const driver = (focused: string[], active: string[]) => {
      const d = createDriver(createTwoWindows(focused, active));
      d.opts = {searchAllWindows: true} as any;
      return d;
    };
    assert.deepEqual(await activePath(driver(both, ['/b'])), createRef('/b-field'));
    assert.deepEqual(await activePath(driver(both, ['/a'])), createRef('/a-field'));
    assert.deepEqual(await activePath(driver(both, [])), createRef('/a-field'));
  });
});
