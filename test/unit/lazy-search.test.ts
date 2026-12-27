import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {searchTree} from '../../lib/atspi/lazy-search.js';
import {ELEMENT_PROPERTIES, buildLazyQuery} from '../../lib/atspi/strategies.js';
import {getRefPath} from '../../lib/atspi/transport.js';
import {FakeTransport, ROLE, STATE, createCalculatorApp, createRef} from '../helpers/fake-transport.js';
import type {FakeNode} from '../helpers/fake-transport.js';

const root = {root: createRef('/root')};
const countCalls = (t: FakeTransport, member: string) => t.calls.filter((c) => c.endsWith(member)).length;

async function search(
  t: FakeTransport,
  strategy: string,
  selector: string,
  options: {limit?: 1; scope?: {root: ReturnType<typeof createRef>; children?: ReturnType<typeof createRef>[]}} = {},
): Promise<string[]> {
  const query = buildLazyQuery(strategy, selector);
  assert.ok(query);
  const found = await searchTree(t, options.scope ?? root, query, {limit: options.limit});
  return found.map((r) => getRefPath(r));
}

/** frame > panel > [b1, panel2 > [b2], b3], plus a second frame > b4 */
function createNestedApp(): FakeNode[] {
  const shown = [STATE.enabled, STATE.showing];
  return [
    {path: '/root', role: ROLE.application, name: 'app', children: ['/f1', '/f2']},
    {path: '/f1', role: ROLE.frame, name: 'One', children: ['/p1']},
    {path: '/p1', role: ROLE.panel, name: 'outer', children: ['/b1', '/p2', '/b3']},
    {path: '/b1', role: ROLE.pushButton, name: 'one', stateBits: shown},
    {path: '/p2', role: ROLE.panel, name: 'inner', children: ['/b2']},
    {path: '/b2', role: ROLE.pushButton, name: 'two', stateBits: shown},
    {path: '/b3', role: ROLE.pushButton, name: 'three'},
    {path: '/f2', role: ROLE.frame, name: 'Two', children: ['/b4']},
    {path: '/b4', role: ROLE.pushButton, name: 'four', stateBits: shown},
  ];
}

describe('searchTree with a predicate string', () => {
  it('returns the matches in document order', async () => {
    const found = await search(new FakeTransport(createNestedApp()), '-linux predicate string', "role == 'button'");
    assert.deepEqual(found, ['/b1', '/b2', '/b3', '/b4']);
  });

  it('can match the root itself', async () => {
    const found = await search(
      new FakeTransport(createNestedApp()),
      '-linux predicate string',
      "role == 'application'",
    );
    assert.deepEqual(found, ['/root']);
  });

  it('reads nothing but the role for a role comparison', async () => {
    const t = new FakeTransport(createNestedApp());
    await search(t, '-linux predicate string', "role == 'button'");
    assert.equal(countCalls(t, 'GetAll'), 0);
    assert.equal(countCalls(t, 'GetState'), 0);
  });

  it('reads the name only of the nodes whose role can match', async () => {
    const t = new FakeTransport(createNestedApp());
    const found = await search(t, '-linux predicate string', "role == 'button' AND name == 'two'");
    assert.deepEqual(found, ['/b2']);
    assert.equal(countCalls(t, 'GetAll'), 4);
  });

  it('reads the states that the predicate names', async () => {
    const t = new FakeTransport(createNestedApp());
    const found = await search(t, '-linux predicate string', "role == 'button' AND showing == FALSE");
    assert.deepEqual(found, ['/b3']);
    assert.equal(countCalls(t, 'GetAll'), 0);
  });

  it('stops at the first match in document order, even if a later one answers first', async () => {
    const full = new FakeTransport(createNestedApp());
    await search(full, '-linux predicate string', "role == 'button'");
    const t = new FakeTransport(createNestedApp());
    const inner = t.call.bind(t);
    // Answers for the first window come last
    t.call = async (...args: Parameters<typeof inner>) => {
      if (args[1].startsWith('/f1') || args[1].startsWith('/p') || args[1] === '/b1') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return await inner(...args);
    };
    assert.deepEqual(await search(t, '-linux predicate string', "role == 'button'", {limit: 1}), ['/b1']);
  });

  it('reads less when it may stop early', async () => {
    const nodes: FakeNode[] = [
      {path: '/root', role: ROLE.application, children: ['/hit', '/rest']},
      {path: '/hit', role: ROLE.pushButton},
      {path: '/rest', role: ROLE.panel, children: ['/mid']},
      {path: '/mid', role: ROLE.panel, children: ['/a', '/b', '/c']},
      {path: '/a', role: ROLE.pushButton},
      {path: '/b', role: ROLE.pushButton},
      {path: '/c', role: ROLE.pushButton},
    ];
    const full = new FakeTransport(nodes);
    await search(full, '-linux predicate string', "role == 'button'");
    const first = new FakeTransport(nodes);
    assert.deepEqual(await search(first, '-linux predicate string', "role == 'button'", {limit: 1}), ['/hit']);
    assert.ok(first.calls.length < full.calls.length, `${first.calls.length} vs ${full.calls.length}`);
  });

  it('searches only the given top-level objects', async () => {
    const found = await search(new FakeTransport(createNestedApp()), '-linux predicate string', "role == 'button'", {
      scope: {root: createRef('/root'), children: [createRef('/f2')]},
    });
    assert.deepEqual(found, ['/b4']);
  });

  it('skips a node that vanishes during the search', async () => {
    const nodes = createNestedApp();
    nodes.find((n) => n.path === '/b2')!.fail = 'org.freedesktop.DBus.Error.UnknownObject';
    const warnings: string[] = [];
    const query = buildLazyQuery('-linux predicate string', "role == 'button'")!;
    const found = await searchTree(new FakeTransport(nodes), root, query, {onWarning: (m) => warnings.push(m)});
    assert.deepEqual(
      found.map((r) => getRefPath(r)),
      ['/b1', '/b3', '/b4'],
    );
    assert.equal(warnings.length, 1);
  });

  it('skips a node whose children vanish between two steps', async () => {
    const t = new FakeTransport(createNestedApp());
    const inner = t.call.bind(t);
    t.call = async (...args: Parameters<typeof inner>) => {
      if (args[1] === '/p1' && args[3] === 'GetChildren') {
        throw new Error('gone');
      }
      return await inner(...args);
    };
    const warnings: string[] = [];
    const query = buildLazyQuery('-linux class chain', 'frame/panel/button')!;
    assert.deepEqual(await searchTree(t, root, query, {onWarning: (m) => warnings.push(m)}), []);
    assert.equal(warnings.length, 1);
  });

  it('fails when the children of the root cannot be read', async () => {
    const nodes = createNestedApp();
    nodes[0].fail = 'gone';
    await assert.rejects(search(new FakeTransport(nodes), '-linux predicate string', "role == 'button'"), /gone/);
  });
});

describe('searchTree with a class chain', () => {
  it('follows the child axis only through matching nodes', async () => {
    const t = new FakeTransport(createNestedApp());
    assert.deepEqual(await search(t, '-linux class chain', 'frame/panel/button'), ['/b1', '/b3']);
    // The root, both frames and the panel are asked for children; the buttons are not
    assert.equal(countCalls(t, 'GetChildren'), 4);
  });

  it('matches at any depth after `**`', async () => {
    const t = new FakeTransport(createNestedApp());
    assert.deepEqual(await search(t, '-linux class chain', '**/button'), ['/b1', '/b2', '/b3', '/b4']);
    assert.deepEqual(await search(t, '-linux class chain', '**/panel/button'), ['/b1', '/b2', '/b3']);
  });

  it('reports a node once when several contexts reach it', async () => {
    const t = new FakeTransport(createNestedApp());
    assert.deepEqual(await search(t, '-linux class chain', '**/panel/**/button'), ['/b1', '/b2', '/b3']);
  });

  it('picks by predicate and index', async () => {
    const t = new FakeTransport(createNestedApp());
    assert.deepEqual(await search(t, '-linux class chain', '**/button[`showing == TRUE`][2]'), ['/b2']);
    assert.deepEqual(await search(t, '-linux class chain', 'frame/panel/button[-1]'), ['/b3']);
    assert.deepEqual(await search(t, '-linux class chain', 'frame/*[2]'), ['/b4']);
    assert.deepEqual(await search(t, '-linux class chain', 'frame/*[3]'), []);
    assert.deepEqual(await search(t, '-linux class chain', 'frame[`name == "Two"`]/button'), ['/b4']);
  });

  it('takes the index among all matches of the step', async () => {
    const t = new FakeTransport(createNestedApp());
    assert.deepEqual(await search(t, '-linux class chain', '**/panel/button[1]'), ['/b1']);
    assert.deepEqual(await search(t, '-linux class chain', '**/panel/button[-1]'), ['/b3']);
    // A position in the middle of the chain narrows it down to one node
    assert.deepEqual(await search(t, '-linux class chain', '**/panel[2]/button'), ['/b2']);
  });

  it('accepts the legacy role spelling', async () => {
    const t = new FakeTransport(createCalculatorApp());
    assert.deepEqual(await search(t, '-linux class chain', '**/push_button[`name == "7"`]'), ['/b7']);
    assert.deepEqual(await search(t, '-linux class chain', '**/push button[`name == "7"`]'), ['/b7']);
  });

  it('finds nothing in an empty scope', async () => {
    const t = new FakeTransport(createNestedApp());
    const found = await search(t, '-linux class chain', '**/button', {
      scope: {root: createRef('/root'), children: []},
    });
    assert.deepEqual(found, []);
  });
});

describe('searchTree with the standard strategies', () => {
  const calc = () => new FakeTransport(createCalculatorApp());

  it('finds by id, accessibility id and name', async () => {
    assert.deepEqual(await search(calc(), 'id', 'calc_7_button'), ['/b7']);
    assert.deepEqual(await search(calc(), 'accessibility id', 'calc_add_button'), ['/bplus']);
    assert.deepEqual(await search(calc(), 'accessibility id', '42'), ['/display']); // an element without an id: the name
    assert.deepEqual(await search(calc(), 'name', '7'), ['/b7']);
  });

  it('finds by class name, including the legacy spellings', async () => {
    for (const name of ['button', 'push button', 'push_button']) {
      assert.deepEqual(await search(calc(), 'class name', name), ['/b7', '/bplus'], name);
    }
    assert.deepEqual(await search(calc(), 'class name', 'frame'), ['/frame']);
  });

  it('takes the name for the accessibility id only of an element that has no id', async () => {
    const nodes = [
      {path: '/root', role: ROLE.application, children: ['/a', '/b']},
      {path: '/a', role: ROLE.pushButton, name: 'OK', id: 'other'},
      {path: '/b', role: ROLE.label, name: 'other'},
    ];
    assert.deepEqual(await search(new FakeTransport(nodes), 'accessibility id', 'other'), ['/a', '/b']);
    assert.deepEqual(await search(new FakeTransport(nodes), 'accessibility id', 'OK'), []);
  });

  it('treats quotes and backslashes in the value literally', async () => {
    const nodes = [
      {path: '/root', role: ROLE.application, children: ['/a']},
      {path: '/a', role: ROLE.label, name: `it's "a" \\ b`},
    ];
    assert.deepEqual(await search(new FakeTransport(nodes), 'name', `it's "a" \\ b`), ['/a']);
  });

  it('reads only what the strategy needs', async () => {
    const byName = calc();
    await search(byName, 'name', '7');
    assert.equal(countCalls(byName, 'GetRole'), 0);
    const t = calc();
    await search(t, 'class name', 'button');
    assert.equal(countCalls(t, 'GetAll'), 0);
    assert.equal(countCalls(t, 'GetState'), 0);
    const byId = calc();
    await search(byId, 'id', 'calc_7_button');
    assert.equal(countCalls(byId, 'GetState'), 0);
    assert.equal(countCalls(byId, 'GetInterfaces'), 0);
  });
});

describe('searchTree with axis indicators', () => {
  const chain = async (selector: string, limit?: 1) =>
    await search(new FakeTransport(createNestedApp()), '-linux class chain', selector, {limit});

  it('finds the parent', async () => {
    assert.deepEqual(await chain('**/button[`name == "two"`]/..'), ['/p2']);
    assert.deepEqual(await chain('**/button/..[`name == "inner"`]'), ['/p2']);
    assert.deepEqual(await chain('**/button/../button[`name == "three"`]'), ['/b3']);
  });

  it('finds the ancestors, nearest first for the position', async () => {
    assert.deepEqual(await chain('**/button[`name == "two"`]/^panel'), ['/p1', '/p2']);
    assert.deepEqual(await chain('**/button[`name == "two"`]/^panel[1]'), ['/p2']);
    assert.deepEqual(await chain('**/button[`name == "two"`]/^*[-2]'), ['/f1']);
    assert.deepEqual(await chain('**/button[`name == "two"`]/^*[-1]'), []); // the root is the last, and no result
    assert.deepEqual(await chain('**/button/^frame'), ['/f1', '/f2']);
  });

  for (const axis of ['..', '^panel']) {
    it(`reports a vanished ancestor only once when several buttons reach it via ${axis}`, async () => {
      const t = new FakeTransport(createNestedApp());
      const call = t.call.bind(t);
      t.call = async (...args: Parameters<typeof call>) => {
        if (args[1] === '/p1' && args[3] === 'GetAll') {
          throw new Error('gone');
        }
        return await call(...args);
      };
      const selector = `**/button/${axis}[\`name == "inner"\`]`;
      const query = buildLazyQuery('-linux class chain', selector)!;
      const warnings: string[] = [];
      const found = await searchTree(t, root, query, {onWarning: (m) => warnings.push(m)});
      assert.deepEqual(found.map(getRefPath), ['/p2']);
      assert.equal(warnings.length, 1);
    });
  }

  it('finds siblings, nearest first for the preceding ones', async () => {
    assert.deepEqual(await chain('**/button[`name == "one"`]/>*'), ['/p2', '/b3']);
    assert.deepEqual(await chain('**/button[`name == "one"`]/>button'), ['/b3']);
    assert.deepEqual(await chain('**/button[`name == "three"`]/<*'), ['/b1', '/p2']);
    assert.deepEqual(await chain('**/button[`name == "three"`]/<*[1]'), ['/p2']);
    assert.deepEqual(await chain('**/button[`name == "three"`]/~*'), ['/b1', '/p2']);
    assert.deepEqual(await chain('**/button[`name == "one"`]/~button'), ['/b3']);
    assert.deepEqual(await chain('frame[`name == "One"`]/>frame'), ['/f2']);
  });

  it('counts overlapping preceding siblings once, nearest first for each context', async () => {
    const children = ['/a', '/b', '/c', '/d', '/e'];
    const nodes = [
      {path: '/root', role: ROLE.application, children},
      ...children.map((path) => ({path, role: ['/b', '/e'].includes(path) ? ROLE.pushButton : ROLE.label})),
    ];
    const find = async (selector: string) => await search(new FakeTransport(nodes), '-linux class chain', selector);
    assert.deepEqual(await find('button/<*[1]'), ['/a']);
    assert.deepEqual(await find('button/<*[2]'), ['/d']);
    assert.deepEqual(await find('button/<*[-1]'), ['/b']);
    assert.deepEqual(await find('button/>*'), ['/c', '/d', '/e']);
    assert.deepEqual(await find('button/~*'), children);
  });

  it('locates a repeated child by its first reference even after a backwards step', async () => {
    const t = new FakeTransport([
      {path: '/root', role: ROLE.application, children: ['/label', '/panel', '/label', '/button']},
      {path: '/label', role: ROLE.label},
      {path: '/panel', role: ROLE.panel},
      {path: '/button', role: ROLE.pushButton},
    ]);
    assert.deepEqual(await search(t, '-linux class chain', 'button/<label/>*[1]'), ['/panel']);
  });

  it('reports a missing sibling only once across overlapping searches', async () => {
    const t = new FakeTransport([
      {path: '/root', role: ROLE.application, children: ['/a', '/b', '/gone', '/c']},
      {path: '/a', role: ROLE.pushButton},
      {path: '/b', role: ROLE.pushButton},
      {path: '/gone', fail: 'gone'},
      {path: '/c', role: ROLE.pushButton},
    ]);
    const query = buildLazyQuery('-linux class chain', '*/~button')!;
    const warnings: string[] = [];
    const found = await searchTree(t, root, query, {onWarning: (m) => warnings.push(m)});
    assert.deepEqual(found.map(getRefPath), ['/a', '/b', '/c']);
    assert.equal(warnings.length, 1);
  });

  it('can start the chain, relative to the node that the search started from', async () => {
    const t = new FakeTransport(createNestedApp());
    const query = buildLazyQuery('-linux class chain', '>*')!;
    const found = await searchTree(t, {root: createRef('/b1')}, query);
    assert.deepEqual(found, []); // the search root has no parent to take siblings from
  });

  it('pools the matches of all context nodes before the position applies', async () => {
    assert.deepEqual(await chain('**/button/^frame'), ['/f1', '/f2']);
    assert.deepEqual(await chain('**/button/..'), ['/p1', '/p2', '/f2']);
    assert.deepEqual(await chain('**/button/^panel[1]'), ['/p1']); // the ancestors of the first button come first
    assert.deepEqual(await chain('**/button/^panel[-1]'), ['/p2']);
    assert.deepEqual(await chain('**/button/>button[-1]'), ['/b3']);
  });

  it('returns the first match in document order with a limit', async () => {
    assert.deepEqual(await chain('**/button/..', 1), ['/p1']);
  });
});

describe('searchTree reads', () => {
  /** Counts the calls per object and member */
  const track = (t: FakeTransport) => {
    const counts = new Map<string, number>();
    const inner = t.call.bind(t);
    t.call = async (...args: Parameters<typeof inner>) => {
      const key = `${args[1]} ${args[3]}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return await inner(...args);
    };
    return counts;
  };

  it('every node once, however many contexts reach it', async () => {
    for (const selector of ['**/panel/**/button', '**/button/~*', '**/button/^panel']) {
      const t = new FakeTransport(createNestedApp());
      const counts = track(t);
      assert.ok((await search(t, '-linux class chain', selector)).length > 0, selector);
      assert.deepEqual(
        [...counts].filter(([, n]) => n > 1),
        [],
        selector,
      );
    }
  });

  it('stops early for an index of 1, and not for the axes that run backwards', async () => {
    const nodes: FakeNode[] = [
      {path: '/root', role: ROLE.application, children: ['/hit', '/rest']},
      {path: '/hit', role: ROLE.pushButton},
      {path: '/rest', role: ROLE.panel, children: ['/mid']},
      {path: '/mid', role: ROLE.panel, children: ['/a', '/b']},
      {path: '/a', role: ROLE.pushButton},
      {path: '/b', role: ROLE.pushButton},
    ];
    const full = new FakeTransport(nodes);
    await search(full, '-linux class chain', '**/button[1]');
    const first = new FakeTransport(nodes);
    assert.deepEqual(await search(first, '-linux class chain', '**/button[1]', {limit: 1}), ['/hit']);
    assert.ok(first.calls.length < full.calls.length);
    // The nearest preceding sibling, not the first one in document order
    const rows = [
      {path: '/root', role: ROLE.application, children: ['/p1', '/p2']},
      {path: '/p1', role: ROLE.panel, children: ['/r1', '/r2', '/r3']},
      {path: '/p2', role: ROLE.panel, children: ['/r4', '/r5']},
      ...['/r1', '/r2', '/r3', '/r4', '/r5'].map((path) => ({path, role: ROLE.pushButton})),
    ];
    const found = await search(new FakeTransport(rows), '-linux class chain', '**/panel/button[-1]/<button', {
      limit: 1,
    });
    assert.deepEqual(found, ['/r4']);
  });

  it('only the properties that its role-less predicate names', async () => {
    const t = new FakeTransport(createNestedApp());
    await search(t, '-linux predicate string', "name == 'two'");
    assert.equal(countCalls(t, 'GetRole'), 0);
  });

  it('a value of the right kind for every property of the schema', async () => {
    const warnings: string[] = [];
    const conditions = {string: "== 'x'", list: "CONTAINS 'x'", boolean: '== TRUE'};
    for (const [property, kind] of ELEMENT_PROPERTIES) {
      const query = buildLazyQuery('-linux predicate string', `${property} ${conditions[kind]}`)!;
      await searchTree(new FakeTransport(createNestedApp()), root, query, {onWarning: (m) => warnings.push(m)});
    }
    assert.deepEqual(warnings, []);
  });
});

describe('searchTree where a toolkit lacks a property, as older Qt lacks the id', () => {
  it('does not ask for the role to tell a missing property from a gone object', async () => {
    const t = new FakeTransport(createCalculatorApp(), 'object', true);
    const call = t.call.bind(t);
    t.call = async <T>(...args: Parameters<FakeTransport['call']>) => {
      if (args[5]?.[1] === 'AccessibleId') {
        throw new Error('Interface org.a11y.atspi.Accessible was not found in object /x');
      }
      return await call<T>(...args);
    };
    assert.deepEqual(await search(t, 'id', 'calc_7_button'), []);
    assert.equal(countCalls(t, 'GetRole'), 0);
  });
});

describe('searchTree for the first match', () => {
  /** root > 400 panels, each with one named button */
  function createWideApp(): FakeNode[] {
    const panels = Array.from({length: 400}, (_, i) => `/p${i}`);
    return [
      {path: '/root', role: ROLE.application, children: panels},
      ...panels.flatMap((path, i) => [
        {path, role: ROLE.panel, children: [`/b${i}`]},
        {path: `/b${i}`, role: ROLE.pushButton, name: `button ${i}`},
      ]),
    ];
  }

  it('reads the branches before the match, not all of them', async () => {
    const all = new FakeTransport(createWideApp());
    await search(all, '-linux predicate string', 'name == "button 399"');
    const t = new FakeTransport(createWideApp());
    assert.deepEqual(await search(t, '-linux predicate string', 'name == "button 5"', {limit: 1}), ['/b5']);
    // The match is in the 6th branch: besides those, only the reads that run ahead of it may happen
    const reads = countCalls(t, 'GetAll');
    assert.ok(reads < countCalls(all, 'GetAll') / 3, `${reads} of ${countCalls(all, 'GetAll')} reads`);
  });
});

describe('searchTree from the root', () => {
  it('leaves out the root unless the query asks for it', async () => {
    const chain = async (selector: string) =>
      await search(new FakeTransport(createNestedApp()), '-linux class chain', selector);
    assert.deepEqual(await chain('frame/..'), []);
    assert.deepEqual(await chain('frame/../frame'), ['/f1', '/f2']);
  });
});
