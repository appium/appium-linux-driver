import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {countNodes, walkTree} from '../../lib/atspi/walker.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

describe('walkTree', () => {
  it('reads the whole tree with names, ids, states and interfaces', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp()), createRef('/root'));
    assert.equal(countNodes(tree), 6);
    assert.equal(tree.roleName, 'application');
    const button = tree.children[0].children[0].children[0];
    assert.equal(button.name, '7');
    assert.equal(button.accessibleId, 'calc_7_button');
    assert.equal(button.roleName, 'button');
    assert.deepEqual(button.interfaces, ['Action']);
    assert.ok(button.states.includes('showing'));
  });

  it('also reads GetAll replies in the array-of-variants form', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp(), 'pairs'), createRef('/root'));
    const button = tree.children[0].children[0].children[0];
    assert.equal(button.name, '7');
    assert.equal(button.accessibleId, 'calc_7_button');
  });

  it('asks for the properties one by one where GetAll is refused, as Qt does', async () => {
    const t = new FakeTransport(createCalculatorApp(), 'object', true);
    const tree = await walkTree(t, createRef('/root'));
    const button = tree.children[0].children[0].children[0];
    assert.equal(button.name, '7');
    assert.equal(button.accessibleId, 'calc_7_button');
    assert.equal(t.calls.filter((c) => c.endsWith('GetAll')).length, 1, 'refused once, then remembered');
    assert.equal(t.calls.filter((c) => c.endsWith('Properties.Get')).length, 6 * 3);
  });

  it('asks for only the requested properties where GetAll is refused', async () => {
    const t = new FakeTransport(createCalculatorApp(), 'object', true);
    const fields = {props: ['Name'] as const, states: false, interfaces: false};
    const tree = await walkTree(t, createRef('/root'), {fields});
    assert.equal(tree.children[0].children[0].children[0].name, '7');
    assert.equal(t.calls.filter((c) => c.endsWith('Properties.Get')).length, 6);
  });

  it('respects maxDepth', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp()), createRef('/root'), {maxDepth: 1});
    assert.equal(countNodes(tree), 2);
  });

  it('reads a single node with maxDepth 0', async () => {
    const t = new FakeTransport(createCalculatorApp());
    const node = await walkTree(t, createRef('/b7'), {maxDepth: 0});
    assert.equal(node.children.length, 0);
    assert.ok(!t.calls.includes('org.a11y.atspi.Accessible.GetChildren'));
  });

  it('stops at maxNodes', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp()), createRef('/root'), {maxNodes: 3});
    assert.ok(countNodes(tree) <= 3);
  });

  it('survives cycles', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/panel')!.children!.push('/root');
    const tree = await walkTree(new FakeTransport(nodes), createRef('/root'));
    assert.equal(countNodes(tree), 6);
  });

  it('ignores null references', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/panel')!.children!.push('/org/a11y/atspi/null');
    const tree = await walkTree(new FakeTransport(nodes), createRef('/root'));
    assert.equal(countNodes(tree), 6);
  });

  it('skips a node that vanishes mid-walk and reports it', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/bplus')!.fail = 'org.freedesktop.DBus.Error.UnknownObject';
    const warnings: string[] = [];
    const tree = await walkTree(new FakeTransport(nodes), createRef('/root'), {onWarning: (m) => warnings.push(m)});
    assert.equal(countNodes(tree), 5);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /bplus/);
  });

  it('fails when the root itself cannot be read', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/root')!.fail = 'gone';
    await assert.rejects(walkTree(new FakeTransport(nodes), createRef('/root')), /gone/);
  });
});

describe('walkTree concurrency', () => {
  it('never has more than 64 calls in flight', async () => {
    const children = Array.from({length: 300}, (_, i) => `/c${i}`);
    const nodes = [{path: '/root', role: 75, children}, ...children.map((path) => ({path}))];
    const fake = new FakeTransport(nodes);
    let active = 0;
    let peak = 0;
    const inner = fake.call.bind(fake);
    fake.call = async (...args: Parameters<typeof inner>) => {
      peak = Math.max(peak, ++active);
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await inner(...args);
      } finally {
        active--;
      }
    };
    const tree = await walkTree(fake, createRef('/root'));
    assert.equal(countNodes(tree), 301);
    assert.ok(peak <= 64, `peak was ${peak}`);
  });
});

describe('walkTree fields', () => {
  const countCalls = (t: FakeTransport, member: string) => t.calls.filter((c) => c.endsWith(member)).length;

  it('reads only the requested groups', async () => {
    const t = new FakeTransport(createCalculatorApp());
    const tree = await walkTree(t, createRef('/root'), {
      fields: {props: ['Name', 'AccessibleId'], states: false, interfaces: false},
    });
    const button = tree.children[0].children[0].children[0];
    assert.equal(button.name, '7');
    assert.equal(button.accessibleId, 'calc_7_button');
    assert.deepEqual(button.states, []);
    assert.deepEqual(button.fields, {props: ['Name', 'AccessibleId'], states: false, interfaces: false});
    assert.equal(countCalls(t, '.GetState'), 0);
    assert.equal(countCalls(t, '.GetInterfaces'), 0);
    assert.equal(countCalls(t, '.GetAll'), 6);
  });

  it('reads just the role and the children when nothing else is requested', async () => {
    const t = new FakeTransport(createCalculatorApp());
    const tree = await walkTree(t, createRef('/root'), {fields: {props: [], states: false, interfaces: false}});
    assert.equal(tree.children[0].roleName, 'frame');
    assert.equal(tree.children[0].name, '');
    assert.equal(countCalls(t, '.GetAll'), 0);
    assert.equal(t.calls.length, 12);
  });
});
