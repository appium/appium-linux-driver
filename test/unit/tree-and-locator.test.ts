import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {needsStateAttributes, selectNodes, toXPath, xpathLiteral} from '../../lib/atspi/locator.js';
import {buildDocument, roleToTag, serializePretty} from '../../lib/atspi/tree.js';
import {walkTree} from '../../lib/atspi/walker.js';
import {FakeTransport, calculatorApp, ref} from '../helpers/fake-transport.js';

async function calculator() {
  return buildDocument(await walkTree(new FakeTransport(calculatorApp()), ref('/root')));
}

describe('roleToTag', () => {
  it('makes role names valid XML names', () => {
    assert.equal(roleToTag('push button'), 'push_button');
    assert.equal(roleToTag('toggle button'), 'toggle_button');
    assert.equal(roleToTag('document web'), 'document_web');
    assert.equal(roleToTag('role-131'), 'role-131');
    assert.equal(roleToTag('3d'), '_3d');
  });
});

describe('page source', () => {
  it('is indented, well-formed XML with the documented attributes', async () => {
    const xml = serializePretty((await calculator()).doc);
    assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<application /);
    assert.match(
      xml,
      /\n {6}<button name="7" role="button" description="" accessibility-id="calc_7_button" enabled="true"/,
    );
    assert.match(xml, /<\/application>$/);
  });

  it('escapes attribute values', async () => {
    const nodes = calculatorApp();
    nodes[3].name = `a "quoted" <tag> & more`;
    const xml = serializePretty(buildDocument(await walkTree(new FakeTransport(nodes), ref('/root'))).doc);
    assert.match(xml, /name="a &quot;quoted&quot; &lt;tag&gt; &amp; more"/);
  });
});

describe('enabled state', () => {
  it('treats sensitive as enabled, as GTK sets only that', async () => {
    const nodes = calculatorApp();
    nodes[3].stateBits = [24]; // sensitive only
    const tree = buildDocument(await walkTree(new FakeTransport(nodes), ref('/root')));
    assert.deepEqual(
      selectNodes(tree, '//button[@enabled="true"]').map((n) => n.name),
      ['7', '+'],
    );
  });
});

describe('locators', () => {
  it('quotes literals containing both quote kinds', () => {
    assert.equal(xpathLiteral('plain'), '"plain"');
    assert.equal(xpathLiteral('say "hi"'), `'say "hi"'`);
    assert.equal(xpathLiteral(`it's "x"`), `concat("it's ", '"', "x", '"', "")`);
  });

  it('finds by accessibility id, id, name, class name and xpath', async () => {
    const tree = await calculator();
    const names = (strategy: string, selector: string) =>
      selectNodes(tree, toXPath(strategy, selector)).map((n) => n.name);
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
    const tree = await calculator();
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
    const tree = await calculator();
    assert.equal(selectNodes(tree, '//*').length, 6);
  });

  it('can exclude the search root, as element-scoped lookups do', async () => {
    const tree = await calculator();
    assert.equal(selectNodes(tree, '//*', true).length, 5);
  });

  it('rejects expressions that do not select nodes', async () => {
    await assert.rejects(async () => selectNodes(await calculator(), 'count(//*)'), /must select nodes/);
  });

  it('reports malformed XPath', async () => {
    await assert.rejects(async () => selectNodes(await calculator(), '//['));
  });

  it('refuses unknown strategies', () => {
    assert.throws(() => toXPath('css selector', 'x'), /Unsupported locator strategy/);
  });
});

describe('element-scoped selection', () => {
  it('resolves relative expressions against the scope element', async () => {
    const tree = await walkTree(new FakeTransport(calculatorApp()), ref('/panel'));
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
    const nodes = calculatorApp();
    nodes.find((n) => n.path === '/display')!.name = 'a\u0001b';
    const doc = buildDocument(await walkTree(new FakeTransport(nodes), ref('/root')));
    assert.match(serializePretty(doc.doc), /name="ab"/);
  });
});

describe('needsStateAttributes', () => {
  it('is false for the built-in name and id locators', () => {
    for (const [strategy, value] of [
      ['id', 'calc_7_button'],
      ['accessibility id', '7'],
      ['name', '7'],
      ['class name', 'push button'],
    ]) {
      assert.equal(needsStateAttributes(toXPath(strategy, value)), false, strategy);
    }
    assert.equal(needsStateAttributes("//button[@name='7' and @role='button']"), false);
  });

  it('is true when the expression may read states or interfaces', () => {
    for (const xpath of [
      '//*[@showing="true"]',
      "//*[contains(@states, 'checkable')]",
      '//*[@enabled]',
      '//*[@*]',
      '//*[attribute::*]',
      '//*[@interfaces]',
    ]) {
      assert.equal(needsStateAttributes(xpath), true, xpath);
    }
  });

  it('gives the same matches as a full walk for expressions that do not need states', async () => {
    const t = new FakeTransport(calculatorApp());
    const full = buildDocument(await walkTree(t, ref('/root')));
    const slim = buildDocument(await walkTree(t, ref('/root'), {detail: 'identity'}));
    const xpath = toXPath('name', '7');
    assert.deepEqual(
      selectNodes(slim, xpath).map((n) => n.ref),
      selectNodes(full, xpath).map((n) => n.ref),
    );
  });
});
