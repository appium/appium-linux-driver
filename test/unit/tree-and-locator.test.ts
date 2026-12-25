import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {getFieldsForAttributes, getRoleTag, listNodes, serializePretty, buildXmlNode} from '../../lib/atspi/tree.js';
import {walkTree} from '../../lib/atspi/walker.js';
import type {NodeInfo} from '../../lib/atspi/walker.js';
import {buildDocument} from '../../lib/locators/index.js';
import {selectElements} from '../../lib/locators/xpath-select.js';
import type {SelectOptions} from '../../lib/locators/xpath-select.js';
import {collectRequestedAttributes} from '../../lib/locators/xpath.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

async function loadCalculator() {
  return await walkTree(new FakeTransport(createCalculatorApp()), createRef('/root'));
}

const writeSource = (tree: NodeInfo) => serializePretty(buildDocument(buildXmlNode(tree)).doc);

async function selectNodes(tree: NodeInfo, expression: string, options?: SelectOptions): Promise<NodeInfo[]> {
  const nodes = listNodes(tree);
  const positions = await selectElements(buildDocument(buildXmlNode(tree)), expression, options);
  return positions.map((position) => nodes[position]);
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
    const xml = writeSource(await loadCalculator());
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
    const xml = writeSource(await walkTree(new FakeTransport(nodes), createRef('/root')));
    assert.match(xml, /name="a &quot;quoted&quot; &lt;tag&gt; &amp; more"/);
  });
});

describe('enabled state', () => {
  it('treats sensitive as enabled, as GTK sets only that', async () => {
    const nodes = createCalculatorApp();
    nodes[3].stateBits = [24]; // sensitive only
    const tree = await walkTree(new FakeTransport(nodes), createRef('/root'));
    assert.deepEqual(
      (await selectNodes(tree, '//button[@enabled="true"]')).map((n) => n.name),
      ['7', '+'],
    );
  });
});

describe('locators', () => {
  it('finds by xpath', async () => {
    const tree = await loadCalculator();
    const names = async (expression: string) => (await selectNodes(tree, expression)).map((n) => n.name);
    assert.deepEqual(await names('//button[@enabled="true"][@showing="true"]'), ['7']);
    assert.deepEqual(await names('//frame//label'), ['42']);
  });

  it('supports XPath 2.0 and newer expressions', async () => {
    const tree = await loadCalculator();
    const names = async (expression: string) => (await selectNodes(tree, expression)).map((n) => n.name);
    assert.deepEqual(await names('//button[matches(@name, "^[0-9]$")]'), ['7']);
    assert.deepEqual(await names('//*[@name = ("7", "42")]'), ['7', '42']);
    assert.deepEqual(await names('//button[lower-case(@role) = "button"][ends-with(@accessibility-id, "_button")]'), [
      '7',
      '+',
    ]);
    assert.deepEqual(await names('(//button)[last()]'), ['+']);
    assert.deepEqual(await names('for $b in //button return $b'), ['7', '+']);
  });

  it('matches several elements in document order', async () => {
    const tree = await loadCalculator();
    assert.equal((await selectNodes(tree, '//*')).length, 6);
  });

  it('can exclude the search root, as element-scoped lookups do', async () => {
    const tree = await loadCalculator();
    assert.equal((await selectNodes(tree, '//*', {excludeRoot: true})).length, 5);
  });

  it('rejects expressions that select anything but elements', async () => {
    const tree = await loadCalculator();
    for (const expression of ['count(//*)', 'exists(//dialog)', '//@name', '//button/@name', '/', '(/*, 1)']) {
      await assert.rejects(async () => await selectNodes(tree, expression), /must select elements/, expression);
    }
  });

  it('reports malformed XPath', async () => {
    await assert.rejects(async () => await selectNodes(await loadCalculator(), '//['));
  });
});

describe('element-scoped selection', () => {
  it('resolves relative expressions against the scope element', async () => {
    const tree = await walkTree(new FakeTransport(createCalculatorApp()), createRef('/panel'));
    assert.deepEqual(
      (await selectNodes(tree, './button', {excludeRoot: true})).map((n) => n.name),
      ['7', '+'],
    );
    assert.equal((await selectNodes(tree, '*', {excludeRoot: true})).length, 3);
    assert.equal((await selectNodes(tree, '//*', {excludeRoot: true})).length, 3);
  });
});

describe('page source', () => {
  it('drops characters that XML cannot represent', async () => {
    const nodes = createCalculatorApp();
    nodes.find((n) => n.path === '/display')!.name = 'a\u0001b';
    const tree = await walkTree(new FakeTransport(nodes), createRef('/root'));
    assert.match(writeSource(tree), /name="ab"/);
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
});

describe('getFieldsForAttributes', () => {
  it('maps attributes to the node data behind them', () => {
    assert.deepEqual(getFieldsForAttributes(new Set(['name'])), {props: ['Name'], states: false, interfaces: false});
    assert.deepEqual(getFieldsForAttributes(new Set(['role'])), {props: [], states: false, interfaces: false});
    assert.deepEqual(getFieldsForAttributes(new Set(['showing', 'interfaces'])), {
      props: [],
      states: true,
      interfaces: true,
    });
    assert.deepEqual(getFieldsForAttributes('all'), {
      props: ['Name', 'Description', 'AccessibleId'],
      states: true,
      interfaces: true,
    });
  });

  it('gives the same matches as a full walk for any expression, with a fraction of the calls', async () => {
    const full = new FakeTransport(createCalculatorApp());
    const fullTree = await walkTree(full, createRef('/root'));
    for (const xpath of [
      '//*[@name="7"]',
      '//*[@accessibility-id="calc_add_button"]',
      '//*[@role="button"]',
      "//button[@showing='true']",
      '//*[@interfaces]',
      '//*[@*]',
    ]) {
      const slim = new FakeTransport(createCalculatorApp());
      const fields = getFieldsForAttributes(collectRequestedAttributes(xpath));
      const slimTree = await walkTree(slim, createRef('/root'), {fields});
      assert.deepEqual(
        (await selectNodes(slimTree, xpath)).map((n) => n.ref),
        (await selectNodes(fullTree, xpath)).map((n) => n.ref),
        xpath,
      );
      assert.ok(slim.calls.length <= full.calls.length, xpath);
    }
  });
});
