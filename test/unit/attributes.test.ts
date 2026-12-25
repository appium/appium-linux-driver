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

describe('element reads', () => {
  const listCalls = async (read: (fake: FakeTransport) => Promise<unknown>, refusesGetAll = false) => {
    const fake = new FakeTransport(createCalculatorApp(), 'object', refusesGetAll);
    await read(fake);
    return fake.calls.map((c) => c.slice(c.lastIndexOf('.') + 1));
  };

  it('asks only for what it returns', async () => {
    const ref = createRef('/b7');
    assert.deepEqual(await listCalls(async (f) => await isElementDisplayed(f, ref)), ['GetState']);
    assert.deepEqual(await listCalls(async (f) => await readElementTagName(f, ref)), ['GetRole']);
    assert.deepEqual(await listCalls(async (f) => await readElementAttribute(f, ref, 'name')), ['GetAll']);
    assert.deepEqual(await listCalls(async (f) => await readElementAttribute(f, ref, 'name'), true), ['GetAll', 'Get']);
  });

  it('fails for a gone object where a property is answered like a missing one, as in Qt', async () => {
    const fake = new FakeTransport(createCalculatorApp(), 'object', true);
    const call = fake.call.bind(fake);
    fake.call = async <T>(...args: Parameters<FakeTransport['call']>) => {
      if (args[3].startsWith('Get') && args[2].endsWith('Properties')) {
        throw new Error('Interface org.a11y.atspi.Accessible was not found in object /gone');
      }
      return await call<T>(...args);
    };
    await assert.rejects(async () => await readElementAttribute(fake, createRef('/gone'), 'name'), /UnknownObject/);
    assert.equal(await readElementAttribute(fake, createRef('/b7'), 'name'), '');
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
