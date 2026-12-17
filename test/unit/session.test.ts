import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {AtspiSession} from '../../lib/atspi/session.js';
import {FakeTransport, createCalculatorApp, createRef} from '../helpers/fake-transport.js';

const createSession = () => {
  const a11y = new FakeTransport(createCalculatorApp());
  const bus = new FakeTransport([]);
  return {a11y, bus, session: new AtspiSession(a11y, bus)};
};

describe('AtspiSession', () => {
  it('works on the accessibility bus for elements and windows', async () => {
    const {session} = createSession();
    const root = createRef('/root');
    assert.deepEqual(
      (await session.listWindows(root)).map((w) => w.name),
      ['Calculator'],
    );
    assert.equal(await session.readElementAttribute(createRef('/b7'), 'name'), '7');
    assert.equal(await session.isElementDisplayed(createRef('/b7')), true);
    assert.match(await session.readPageSource({appRef: root, window: null}), /calc_7_button/);
    const found = await session.prepareLookup('name', '7')({appRef: root, window: null});
    assert.equal(found.length, 1);
  });

  it('does not touch the session bus for any of that', async () => {
    const {session, bus} = createSession();
    await session.readElementAttribute(createRef('/b7'), 'name');
    await session.listWindows(createRef('/root'));
    assert.deepEqual(bus.calls, []);
  });

  it('closes both connections', () => {
    let closed = 0;
    const transport = {
      call: async () => undefined as never,
      close: () => {
        closed++;
      },
    };
    new AtspiSession(transport, {...transport}).close();
    assert.equal(closed, 2);
  });
});
