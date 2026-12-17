import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  isElementDisplayed,
  isElementEnabled,
  isElementSelected,
  readElementAttribute,
  readElementTagName,
  readElementText,
} from '../../lib/atspi/attributes.js';
import {getRefBus, getRefKey, getRefPath} from '../../lib/atspi/transport.js';
import {BUS, FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

const t = () => new FakeTransport(createCalculatorApp());

describe('readElementAttribute', () => {
  it('reads the attributes of the page source', async () => {
    const read = async (path: string, name: string) => await readElementAttribute(t(), createRef(path), name);
    assert.equal(await read('/b7', 'name'), '7');
    assert.equal(await read('/b7', 'role'), 'button');
    assert.equal(await read('/b7', 'id'), 'calc_7_button');
    assert.equal(await read('/b7', 'accessibility-id'), 'calc_7_button');
    assert.equal(await read('/display', 'description'), 'result');
    assert.equal(await read('/b7', 'interfaces'), 'Action');
    assert.match((await read('/b7', 'states')) ?? '', /enabled/);
  });

  it('reads states as true or false, and says null for anything else', async () => {
    const read = async (path: string, name: string) => await readElementAttribute(t(), createRef(path), name);
    assert.equal(await read('/b7', 'showing'), 'true');
    assert.equal(await read('/bplus', 'showing'), 'false');
    assert.equal(await read('/bplus', 'enabled'), 'true');
    assert.equal(await read('/b7', 'no-such-attribute'), null);
    assert.equal(await read('/b7', 'value'), null);
    assert.equal(await read('/b7', 'text'), null);
  });
});

describe('element state', () => {
  it('tells whether an element is displayed, enabled or selected', async () => {
    assert.equal(await isElementDisplayed(t(), createRef('/b7')), true);
    assert.equal(await isElementDisplayed(t(), createRef('/bplus')), false);
    assert.equal(await isElementEnabled(t(), createRef('/bplus')), true);
    assert.equal(await isElementEnabled(t(), createRef('/label-missing')).catch(() => 'gone'), 'gone');
    assert.equal(await isElementSelected(t(), createRef('/b7')), false);
  });

  it('reads the tag name and the text', async () => {
    assert.equal(await readElementTagName(t(), createRef('/b7')), 'button');
    assert.equal(await readElementText(t(), createRef('/bplus')), '+'); // no Text interface: the name
  });
});

describe('ObjectRef', () => {
  it('keeps the bus name and path out of reach', () => {
    const ref = createRef('/x');
    // @ts-expect-error callers outside the transport cannot look inside
    assert.equal(ref.path, undefined);
    // @ts-expect-error
    assert.equal(ref.bus, undefined);
    assert.equal(getRefBus(ref), BUS);
    assert.equal(getRefPath(ref), '/x');
    assert.equal(getRefKey(ref), `${BUS}/x`);
  });
});
