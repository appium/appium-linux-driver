import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';

import {HelperRequestError} from '../../lib/helper/client.js';
import {DISPLAY_PROTOCOL, ERROR_INTERNAL, ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {FakeHelper} from '../helpers/fake-helper.js';
import {createDriver, createHelper} from '../helpers/mouse-session.js';

const MONITORS = [
  {
    id: 'DP-1',
    name: 'DP-1',
    x: 0,
    y: 0,
    width: 2048,
    height: 1152,
    pixelWidth: 2048,
    pixelHeight: 1152,
    scale: 1,
    primary: true,
  },
  {
    id: 'DP-2',
    name: 'DP-2',
    x: 2048,
    y: 0,
    width: 1280,
    height: 720,
    pixelWidth: 1600,
    pixelHeight: 900,
    scale: 1.25,
    primary: false,
  },
];

describe('linux: listDisplays', () => {
  it('returns the monitors of the helper', async () => {
    const helper = createHelper();
    helper.displays = MONITORS;
    assert.deepEqual(await createDriver(helper).linuxListDisplays(), MONITORS);
    assert.deepEqual(helper.requests, ['display.list']);
  });

  it('is an extension command that the driver knows', async () => {
    const {executeMethodMap} = await import('../../lib/execute-method-map.js');
    assert.equal(executeMethodMap['linux: listDisplays'].command, 'linuxListDisplays');
  });

  it('reports a session without a Wayland display as unsupported', async () => {
    const helper = new FakeHelper(new HelperRequestError('no Wayland display', ERROR_UNAVAILABLE));
    await assert.rejects(async () => await createDriver(helper).linuxListDisplays(), errors.UnsupportedOperationError);
  });

  it('reports a failure of the compositor as an unknown error', async () => {
    const helper = new FakeHelper(new HelperRequestError('the compositor is stuck', ERROR_INTERNAL));
    await assert.rejects(async () => await createDriver(helper).linuxListDisplays(), errors.UnknownError);
  });

  it('asks for an update of an old helper', async () => {
    const helper = createHelper();
    helper.protocol = DISPLAY_PROTOCOL - 1;
    await assert.rejects(async () => await createDriver(helper).linuxListDisplays(), /update the helper/);
  });
});
