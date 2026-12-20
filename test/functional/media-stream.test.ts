import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {BidiClient} from '../helpers/bidi-client.js';
import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

describe('LinuxDriver - screen stream over BiDi', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser;
  let bidi: BidiClient | null = null;

  beforeEach(async () => {
    driver = await remote({
      hostname: HOST,
      port: PORT,
      capabilities: {
        platformName: 'linux',
        webSocketUrl: true,
        'appium:automationName': 'Linux',
        'appium:appPath': TEST_APP,
      } as WebdriverIO.Capabilities,
      logLevel: 'error',
    });
  });

  afterEach(async () => {
    bidi?.close();
    bidi = null;
    await driver?.deleteSession();
  });

  it('streams JPEG pictures of the screen and ends the stream when asked', async () => {
    bidi = await BidiClient.connect(String(driver.capabilities.webSocketUrl));
    await bidi.send('session.subscribe', {events: ['appium:mediaStream']});

    const info = (await driver.executeScript('linux: startMediaStream', [{fps: 10, scale: 50}])) as {
      streamId: string;
      width: number;
      height: number;
    };
    assert.ok(info.width > 0 && info.height > 0, JSON.stringify(info));
    const started = await bidi.waitForEvent('appium:mediaStream.started');
    assert.equal(started.streamId, info.streamId);

    const units = await bidi.waitForEvent('appium:mediaStream.units');
    const [unit] = units.units;
    const jpeg = Buffer.from(unit.data, 'base64');
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], 'not a JPEG');
    assert.equal(unit.track, 'jpeg');

    await driver.executeScript('linux: stopMediaStream', [{streamId: info.streamId}]);
    const ended = await bidi.waitForEvent('appium:mediaStream.ended');
    assert.deepEqual(ended, {streamId: info.streamId, reason: 'stopped'});
  });

  // The streamer is built by `.github/scripts/run-e2e.sh`, which says where it is; the compositor then streams to it
  it(
    'streams the screen through PipeWire when the streamer is installed',
    {skip: !process.env.APPIUM_LINUX_STREAMER},
    async () => {
      bidi = await BidiClient.connect(String(driver.capabilities.webSocketUrl));
      await bidi.send('session.subscribe', {events: ['appium:mediaStream']});

      const info = (await driver.executeScript('linux: startMediaStream', [{fps: 10}])) as {
        streamId: string;
        capture: string;
        width: number;
        height: number;
      };
      assert.equal(info.capture, 'pipewire', JSON.stringify(info));
      assert.ok(info.width > 0 && info.height > 0);
      const started = await bidi.waitForEvent('appium:mediaStream.started');
      assert.equal(started.capture, 'pipewire');
      const format = await bidi.waitForEvent('appium:mediaStream.formatChanged');
      assert.deepEqual([format.width, format.height], [info.width, info.height]);

      // A screen that does not change makes one picture, which the heartbeat sends again: the units go on all the same
      const first = await bidi.waitForEvent('appium:mediaStream.units');
      assert.deepEqual([...Buffer.from(first.units[0].data, 'base64').subarray(0, 3)], [0xff, 0xd8, 0xff]);
      await bidi.waitForEvent('appium:mediaStream.units', (p) => p.units[0].seq >= 2, 15_000);

      await driver.executeScript('linux: stopMediaStream', [{streamId: info.streamId}]);
      await bidi.waitForEvent('appium:mediaStream.ended');
    },
  );
});
