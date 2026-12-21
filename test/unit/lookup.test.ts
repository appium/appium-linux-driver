import assert from 'node:assert/strict';
import {after, describe, it} from 'node:test';

import {ElementGoneError, prepareLookup, readPageSource} from '../../lib/atspi/lookup.js';
import {getRefPath} from '../../lib/atspi/transport.js';
import {InvalidLocatorError, XPathRunner} from '../../lib/locators/index.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

const xpath = new XPathRunner();
const scope = {appRef: createRef('/root'), window: null};
const paths = async (t: FakeTransport, strategy: string, selector: string, first = false) =>
  (await prepareLookup(t, xpath, strategy, selector, {first})(scope)).map((r) => getRefPath(r));

after(() => xpath.close());

describe('prepareLookup', () => {
  it('gives the same matches for the XPath and the lazy form of a locator', async () => {
    const t = new FakeTransport(createCalculatorApp());
    assert.deepEqual(await paths(t, 'xpath', '//button'), await paths(t, 'class name', 'button'));
    assert.deepEqual(await paths(t, 'xpath', '//*[@name="7"]'), await paths(t, 'name', '7'));
    assert.deepEqual(await paths(t, 'xpath', '//*[@accessibility-id="calc_add_button"]'), ['/bplus']);
  });

  it('returns only the first match when asked to', async () => {
    const t = new FakeTransport(createCalculatorApp());
    assert.deepEqual(await paths(t, 'xpath', '//button', true), ['/b7']);
    assert.deepEqual(await paths(t, 'class name', 'button', true), ['/b7']);
  });

  it('rejects an unknown strategy and a malformed selector before reading anything', () => {
    const t = new FakeTransport(createCalculatorApp());
    assert.throws(
      () => prepareLookup(t, xpath, 'css selector', 'a'),
      /Invalid 'css selector' locator: .*one of: xpath/,
    );
    assert.throws(() => prepareLookup(t, xpath, '-linux class chain', 'a//b'), InvalidLocatorError);
    assert.deepEqual(t.calls, []);
  });

  it('reports a malformed XPath when the lookup runs', async () => {
    const t = new FakeTransport(createCalculatorApp());
    await assert.rejects(async () => await prepareLookup(t, xpath, 'xpath', '//[')(scope), InvalidLocatorError);
  });

  it('searches below the context element only, and says when it is gone', async () => {
    const t = new FakeTransport(createCalculatorApp());
    const context = createRef('/panel');
    for (const [strategy, selector] of [
      ['xpath', './button'],
      ['-linux class chain', 'button'],
    ] as const) {
      const found = await prepareLookup(t, xpath, strategy, selector)({...scope, context});
      assert.deepEqual(
        found.map((r) => getRefPath(r)),
        ['/b7', '/bplus'],
      );
    }
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/panel')!.fail = 'org.freedesktop.DBus.Error.UnknownObject';
    for (const [strategy, selector] of [
      ['xpath', './button'],
      ['name', '7'],
    ] as const) {
      await assert.rejects(
        async () => await prepareLookup(new FakeTransport(nodes), xpath, strategy, selector)({...scope, context}),
        ElementGoneError,
      );
    }
  });
});

describe('prepareLookup errors', () => {
  it('reports a locator error from an element as such, whatever its selector says', async () => {
    const lookUp = prepareLookup(new FakeTransport(createCalculatorApp()), xpath, 'xpath', ".//a[@name='Disconnected'");
    await assert.rejects(async () => await lookUp({...scope, context: createRef('/panel')}), InvalidLocatorError);
  });
});

describe('prepareLookup from an element', () => {
  it('never returns the element itself', async () => {
    const t = new FakeTransport(createCalculatorApp());
    const context = createRef('/panel');
    const find = async (selector: string) =>
      (await prepareLookup(t, xpath, '-linux class chain', selector)({...scope, context})).map((r) => getRefPath(r));
    assert.deepEqual(await find('**/button/..'), []);
    assert.deepEqual(await find('**/button/^*'), []);
  });
});

describe('readPageSource', () => {
  it('serializes the tree of the scope', async () => {
    const source = await readPageSource(new FakeTransport(createCalculatorApp()), scope);
    assert.match(source, /^<\?xml/);
    assert.match(source, /accessibility-id="calc_7_button"/);
  });
});
