import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {collectRequestedAttributes, selectNodes, buildXPath, quoteXPathLiteral} from '../../lib/atspi/locator.js';
import {buildDocument, getFieldsForAttributes, getRoleTag, serializePretty} from '../../lib/atspi/tree.js';
import {walkTree} from '../../lib/atspi/walker.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

async function loadCalculator() {
  return buildDocument(await walkTree(new FakeTransport(createCalculatorApp()), createRef('/root')));
}

describe('getRoleTag', () => {
  it('makes role names valid XML names', () => {
    assert.equal(getRoleTag('push button'), 'push_button');
    assert.equal(getRoleTag('toggle button'), 'toggle_button');
    assert.equal(getRoleTag('document web'), 'document_web');
    assert.equal(getRoleTag('role-131'), 'role-131');
    assert.equal(getRoleTag('3d'), '_3d');
  });
});

describe('page source', () => {
  it('is indented, well-formed XML with the documented attributes', async () => {
    const xml = serializePretty((await loadCalculator()).doc);
    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<application /);
    assert.match(
      xml,
      /\n {6}<button name="7" role="button" description="" accessibility-id="calc_7_button" enabled="true"/,
    );
    assert.match(xml, /<\/application>$/);
  });

  it('escapes attribute values', async () => {
    const nodes = createCalculatorApp();
    nodes[3].name = `a "quoted" <tag> & more`;
    const xml = serializePretty(buildDocument(await walkTree(new FakeTransport(nodes), createRef('/root'))).doc);
    assert.match(xml, /name="a &quot;quoted&quot; &lt;tag&gt; &amp; more"/);
  });
});

describe('enabled state', () => {
  it('treats sensitive as enabled, as GTK sets only that', async () => {
    const nodes = createCalculatorApp();
    nodes[3].stateBits = [24]; // sensitive only
    const tree = buildDocument(await walkTree(new FakeTransport(nodes), createRef('/root')));
    assert.deepEqual(
      selectNodes(tree, '//button[@enabled="true"]').map((n) => n.name),
      ['7', '+'],
    );
  });
});

describe('locators', () => {
  it('quotes literals containing both quote kinds', () => {
    assert.equal(quoteXPathLiteral('plain'), '"plain"');
    assert.equal(quoteXPathLiteral('say "hi"'), `'say "hi"'`);
    assert.equal(quoteXPathLiteral(`it's "x"`), `concat("it's ", '"', "x", '"', "")`);
  });

  it('finds by accessibility id, id, name, class name and xpath', async () => {
    const tree = await loadCalculator();
    const names = (strategy: string, selector: string) =>
      selectNodes(tree, buildXPath(strategy, selector)).map((n) => n.name);
    assert.deepEqual(names('id', 'calc_7_button'), ['7']);
    assert.deepEqual(names('accessibility id', 'calc_add_button'), ['+']);
    assert.deepEqual(names('accessibility id', '42'), ['42']); // falls back to the name
    assert.deepEqual(names('name', '7'), ['7']);
    assert.deepEqual(names('class name', 'button'), ['7', '+']);
    assert.deepEqual(names('class name', 'push button'), ['7', '+']); // legacy ATK spelling
    assert.deepEqual(names('class name', 'push_button'), ['7', '+']);
    assert.deepEqual(names('xpath', '//button[@enabled="true"][@showing="true"]'), ['7']);
    assert.deepEqual(names('xpath', '//frame//label'), ['42']);
  });

  it('supports XPath 2.0 and newer expressions', async () => {
    const tree = await loadCalculator();
    const names = (expression: string) => selectNodes(tree, expression).map((n) => n.name);
    assert.deepEqual(names('//button[matches(@name, "^[0-9]$")]'), ['7']);
    assert.deepEqual(names('//*[@name = ("7", "42")]'), ['7', '42']);
    assert.deepEqual(names('//button[lower-case(@role) = "button"][ends-with(@accessibility-id, "_button")]'), [
      '7',
      '+',
    ]);
    assert.deepEqual(names('(//button)[last()]'), ['+']);
    assert.deepEqual(names('for $b in //button return $b'), ['7', '+']);
  });

  it('matches several elements in document order', async () => {
    const tree = await loadCalculator();
    assert.equal(selectNodes(tree, '//*').length, 6);
  });

  it('can exclude the search root, as element-scoped lookups do', async () => {
    const tree = await loadCalculator();
    assert.equal(selectNodes(tree, '//*', true).length, 5);
  });

  it('rejects expressions that do not select nodes', async () => {
    await assert.rejects(async () => selectNodes(await loadCalculator(), 'count(//*)'), /must select nodes/);
  });

  it('reports malformed XPath', async () => {
    await assert.rejects(async () => selectNodes(await loadCalculator(), '//['));
  });

  it('refuses unknown strategies', () => {
    assert.throws(() => buildXPath('css selector', 'x'), /Unsupported locator strategy/);
  });
});

describe('element-scoped selection', () => {
  it('resolves relative expressions against the scope element', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp()), createRef('/panel'));
    const doc = buildDocument(tree);
    assert.deepEqual(
      selectNodes(doc, './button', true).map((n) => n.name),
      ['7', '+'],
    );
    assert.equal(selectNodes(doc, '*', true).length, 3);
    assert.equal(selectNodes(doc, '//*', true).length, 3);
  });
});

describe('page source', () => {
  it('drops characters that XML cannot represent', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/display')!.name = 'a\u0001b';
    const doc = buildDocument(await walkTree(new FakeTransport(nodes), createRef('/root')));
    assert.match(serializePretty(doc.doc), /name="ab"/);
  });
});

describe('collectRequestedAttributes', () => {
  const getAttrs = (xpath: string) => {
    const result = collectRequestedAttributes(xpath);
    return result === 'all' ? 'all' : [...result].sort();
  };

  it('lists the attributes that the expression names', () => {
    assert.deepEqual(getAttrs("//button[@name='7' and @showing]"), ['name', 'showing']);
    assert.deepEqual(getAttrs('//*[@enabled]/@states'), ['enabled', 'states']);
    assert.deepEqual(getAttrs('//button'), []);
    assert.deepEqual(getAttrs('//a[ancestor::b/attribute::checked = "true"]'), ['checked']);
    assert.deepEqual(getAttrs('//*[string(@name) = "x"]'), ['name']);
  });

  it('asks for everything when the attributes are not named', () => {
    for (const xpath of [
      '//*[@*]',
      '//*[attribute::*]',
      '//*[attribute::node()]',
      '//*[attribute()]',
      '//*[@*:name]',
    ]) {
      assert.equal(getAttrs(xpath), 'all', xpath);
    }
    assert.equal(getAttrs('//*[serialize(.) = ""]'), 'all');
    assert.equal(getAttrs('//*[deep-equal(., .)]'), 'all');
    assert.equal(getAttrs('not an xpath ['), 'all');
  });

  it('is minimal for the built-in locators', () => {
    assert.deepEqual(getAttrs(buildXPath('id', 'x')), ['accessibility-id']);
    assert.deepEqual(getAttrs(buildXPath('name', 'x')), ['name']);
    assert.deepEqual(getAttrs(buildXPath('accessibility id', 'x')), ['accessibility-id', 'name']);
    assert.deepEqual(getAttrs(buildXPath('class name', 'push button')), ['role']);
  });
});

describe('getFieldsForAttributes', () => {
  it('maps attributes to the node data behind them', () => {
    assert.deepEqual(getFieldsForAttributes(new Set(['name'])), {props: true, states: false, interfaces: false});
    assert.deepEqual(getFieldsForAttributes(new Set(['role'])), {props: false, states: false, interfaces: false});
    assert.deepEqual(getFieldsForAttributes(new Set(['showing', 'interfaces'])), {
      props: false,
      states: true,
      interfaces: true,
    });
    assert.deepEqual(getFieldsForAttributes('all'), {props: true, states: true, interfaces: true});
  });

  it('gives the same matches as a full walk for any expression, with a fraction of the calls', async () => {
    const full = new FakeTransport(createCalculatorApp());
    const fullDoc = buildDocument(await walkTree(full, createRef('/root')));
    for (const xpath of [
      buildXPath('name', '7'),
      buildXPath('id', 'calc_add_button'),
      buildXPath('class name', 'push button'),
      "//button[@showing='true']",
      '//*[@interfaces]',
      '//*[@*]',
    ]) {
      const slim = new FakeTransport(createCalculatorApp());
      const fields = getFieldsForAttributes(collectRequestedAttributes(xpath));
      const slimDoc = buildDocument(await walkTree(slim, createRef('/root'), {fields}));
      assert.deepEqual(
        selectNodes(slimDoc, xpath).map((n) => n.ref),
        selectNodes(fullDoc, xpath).map((n) => n.ref),
        xpath,
      );
      assert.ok(slim.calls.length <= full.calls.length, xpath);
    }
  });
});
