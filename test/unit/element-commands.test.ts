import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import {HelperRequestError} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {FakeHelper, createHelperManager} from '../helpers/fake-helper.js';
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
    {path: '/root', role: ROLE.application, children: ['/field', '/label', '/button']},
    {path: '/field', role: ROLE.text, text: 'ab', interfaces: ['Text', 'EditableText']},
    {path: '/label', role: ROLE.label, name: 'plain'},
    {path: '/button', role: ROLE.pushButton, actions: ['click']},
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
  const createFocusApp = (focused: string[]) =>
    new FakeTransport(
      [
        {path: '/root', role: ROLE.application, children: ['/frame']},
        {path: '/frame', role: ROLE.frame, children: ['/table', '/field']},
        {path: '/table', role: ROLE.panel, children: ['/cell']},
        {path: '/cell', role: ROLE.label},
        {path: '/field', role: ROLE.text},
      ].map((node) => (focused.includes(node.path) ? {...node, stateBits: [STATE.focused]} : node)),
    );

  it('returns the element that has the focus', async () => {
    const driver = createDriver(createFocusApp(['/field']));
    const {ELEMENT} = (await driver.active()) as any;
    assert.deepEqual(driver.elements.resolve(ELEMENT), createRef('/field'));
  });

  it('returns the deepest element when its ancestors are focused too', async () => {
    const driver = createDriver(createFocusApp(['/table', '/cell']));
    const {ELEMENT} = (await driver.active()) as any;
    assert.deepEqual(driver.elements.resolve(ELEMENT), createRef('/cell'));
  });

  it('fails when nothing is focused', async () => {
    const driver = createDriver(createFocusApp([]));
    await assert.rejects(async () => await driver.active(), /No element has the keyboard focus/);
  });
});
