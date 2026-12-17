import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {getRefPath} from '../../lib/atspi/transport.js';
import {countNodes} from '../../lib/atspi/walker.js';
import {WindowGoneError, listWindows, walkWindowScope, buildWindowHandle} from '../../lib/atspi/windows.js';
import {FakeTransport, ROLE, STATE, createRef} from '../helpers/fake-transport.js';
import type {FakeNode} from '../helpers/fake-transport.js';

const POPUP_MENU = 41;
const DIALOG = 16;

/** Two frames and a dialog, plus a popup menu that is a top-level object of its own */
function createMultiWindowApp(): FakeNode[] {
  return [
    {path: '/root', role: ROLE.application, name: 'app', children: ['/main', '/second', '/dialog', '/menu']},
    {path: '/main', role: ROLE.frame, name: 'Main', stateBits: [STATE.focused, 1], children: ['/b1']},
    {path: '/b1', role: ROLE.pushButton, name: 'one'},
    {path: '/second', role: ROLE.frame, name: 'Second', children: ['/b2']},
    {path: '/b2', role: ROLE.pushButton, name: 'two'},
    {path: '/dialog', role: DIALOG, name: 'Confirm', children: ['/b3']},
    {path: '/b3', role: ROLE.pushButton, name: 'three'},
    {path: '/menu', role: POPUP_MENU, name: 'Context', children: ['/item']},
    {path: '/item', role: ROLE.label, name: 'Copy'},
  ];
}

const collectNames = (node: {name: string; children: any[]}): string[] => [
  node.name,
  ...node.children.flatMap((c) => collectNames(c)),
];

describe('windows', () => {
  it('lists frames and dialogs, but not popup menus', async () => {
    const windows = await listWindows(new FakeTransport(createMultiWindowApp()), createRef('/root'));
    assert.deepEqual(
      windows.map((w) => w.name),
      ['Main', 'Second', 'Confirm'],
    );
    assert.deepEqual(
      windows.map((w) => w.active),
      [true, false, false],
    );
  });

  it('derives stable, distinct handles', async () => {
    const windows = await listWindows(new FakeTransport(createMultiWindowApp()), createRef('/root'));
    assert.equal(new Set(windows.map((w) => w.handle)).size, 3);
    assert.equal(windows[0].handle, buildWindowHandle(createRef('/main')));
    assert.match(windows[0].handle, /^[0-9a-f]{16}$/);
  });

  it('walks everything without a window', async () => {
    const tree = await walkWindowScope(new FakeTransport(createMultiWindowApp()), createRef('/root'), null);
    assert.equal(countNodes(tree), 9);
  });

  it('limits the scope to the window and the transient objects', async () => {
    const tree = await walkWindowScope(
      new FakeTransport(createMultiWindowApp()),
      createRef('/root'),
      createRef('/second'),
    );
    assert.deepEqual(collectNames(tree), ['app', 'Second', 'two', 'Context', 'Copy']);
  });

  it('reports a window that is gone', async () => {
    const nodes = createMultiWindowApp();
    nodes.find((n) => n.path === '/root')!.children = ['/main'];
    await assert.rejects(
      async () => await walkWindowScope(new FakeTransport(nodes), createRef('/root'), createRef('/second')),
      WindowGoneError,
    );
  });
});

describe('walkWindowScope errors', () => {
  /** Fails the child listing of one object; the shallow read of the top-level objects does not list children */
  const failChildrenOf = (path: string, message: string) => {
    const fake = new FakeTransport(createMultiWindowApp());
    const inner = fake.call.bind(fake);
    fake.call = async (...args: Parameters<typeof inner>) => {
      if (args[1] === path && args[3] === 'GetChildren') {
        throw new Error(message);
      }
      return await inner(...args);
    };
    return fake;
  };

  it('reports the selected window closing during the walk as gone', async () => {
    const fake = failChildrenOf('/main', 'org.freedesktop.DBus.Error.UnknownObject');
    await assert.rejects(
      async () => await walkWindowScope(fake, createRef('/root'), createRef('/main')),
      WindowGoneError,
    );
  });

  it('drops a menu that closed during the walk', async () => {
    const fake = failChildrenOf('/menu', 'org.freedesktop.DBus.Error.UnknownObject');
    const tree = await walkWindowScope(fake, createRef('/root'), createRef('/main'));
    assert.deepEqual(
      tree.children.map((c) => getRefPath(c.ref)),
      ['/main'],
    );
  });

  it('does not hide other failures', async () => {
    const fake = failChildrenOf('/main', 'Invalid arguments');
    await assert.rejects(
      async () => await walkWindowScope(fake, createRef('/root'), createRef('/main')),
      /Invalid arguments/,
    );
  });

  it('keeps windows apart with the minimal fields of a role-only locator', async () => {
    const fields = {props: false, states: false, interfaces: false};
    const fake = new FakeTransport(createMultiWindowApp());
    const tree = await walkWindowScope(fake, createRef('/root'), createRef('/second'), {fields});
    assert.deepEqual(
      tree.children.map((c) => getRefPath(c.ref)),
      ['/second', '/menu'],
    );
  });
});
