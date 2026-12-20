import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';

import type {BiDiEvent} from '@appium/types';
import {errors} from 'appium/driver.js';

import type {LinuxDriver} from '../../lib/driver.js';
import {JPEG_PROTOCOL} from '../../lib/helper/protocol.js';
import {createFakeJpeg} from '../helpers/fake-helper.js';
import type {FakeHelper} from '../helpers/fake-helper.js';
import {createDriver, createHelper} from '../helpers/mouse-session.js';

// The pictures that the stream drops have to be collected before the memory is read
v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;

const MODULE = 'appium:mediaStream';

interface Setup {
  driver: LinuxDriver;
  helper: FakeHelper;
  events: BiDiEvent[];
  /** The events of one kind, such as `units` */
  filterEvents(name: string): BiDiEvent[];
}

const drivers: LinuxDriver[] = [];

/** A driver whose BiDi client is subscribed to the module, if `subscribed`, and records the events that reach it */
function setup(subscribed = true): Setup {
  const helper = createHelper();
  const driver = createDriver(helper);
  driver.log.debug = () => {};
  driver.bidiEventSubs = subscribed ? {[MODULE]: ['']} : {};
  const events: BiDiEvent[] = [];
  driver.eventEmitter.on('bidiEvent', (event: BiDiEvent) => events.push(event));
  drivers.push(driver);
  return {driver, helper, events, filterEvents: (name) => events.filter((e) => e.method === `${MODULE}.${name}`)};
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('linux: startMediaStream', () => {
  afterEach(async () => {
    await Promise.all(drivers.splice(0).map((d) => d.streams.stopAll()));
  });

  it('declares the BiDi events of the module', async () => {
    const {LinuxDriver} = await import('../../lib/driver.js');
    assert.deepEqual(Object.keys(LinuxDriver.newBidiEvents?.[MODULE] ?? {}), [
      'started',
      'formatChanged',
      'units',
      'ended',
    ]);
  });

  it('starts with the defaults, takes the size from the first picture and announces the stream', async () => {
    const {driver, helper, filterEvents} = setup();
    helper.takeJpeg = () => createFakeJpeg(1280, 720);
    const info = await driver.linuxStartMediaStream();
    assert.deepEqual(
      {...info, streamId: undefined},
      {
        streamId: undefined,
        kind: 'jpeg',
        tracks: ['jpeg'],
        codec: 'jpeg',
        event: MODULE,
        width: 1280,
        height: 720,
      },
    );
    assert.deepEqual(helper.screenshots[0], {format: 'jpeg', quality: 80, scale: 100});
    assert.deepEqual(filterEvents('started')[0].params, {...info});
  });

  it('sends the pictures as droppable units with a number each', async () => {
    const {driver, helper, filterEvents} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    const {streamId} = await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => filterEvents('units').length >= 3, 'three units');
    const [first, second] = filterEvents('units');
    assert.equal(first.params?.streamId, streamId);
    assert.equal(first.params?.dropped, 0);
    assert.deepEqual(first.delivery, {policy: 'droppable'});
    assert.deepEqual(
      first.params?.units.map((u: any) => [u.track, u.seq, u.key]),
      [['jpeg', 0, true]],
    );
    assert.equal(second.params?.units[0].seq, 1);
    assert.deepEqual(Buffer.from(first.params?.units[0].data, 'base64'), createFakeJpeg(640, 480, 0));
  });

  it('passes the options to the helper and takes the area of a display', async () => {
    const {driver, helper} = setup();
    helper.displays = [
      {
        id: 'DP-2',
        name: 'DP-2',
        rect: {x: 2048, y: 0, width: 1280, height: 720},
        pixelWidth: 1280,
        pixelHeight: 720,
        scale: 1,
        primary: true,
      },
    ];
    await driver.linuxStartMediaStream('jpeg', 2, 40, 50, 'DP-2');
    assert.deepEqual(helper.screenshots[0], {
      area: {x: 2048, y: 0, width: 1280, height: 720},
      format: 'jpeg',
      quality: 40,
      scale: 50,
    });
  });

  it('does not take pictures while nobody is subscribed to the units', async () => {
    const {driver, helper, filterEvents} = setup(false);
    await driver.linuxStartMediaStream('jpeg', 30);
    await pause(150);
    assert.equal(helper.screenshots.length, 1, 'only the first picture, which proves that the screen can be taken');
    assert.equal(filterEvents('units').length, 0);
  });

  it('does not repeat a picture that has not changed, until the idle heartbeat is due', async () => {
    const {driver, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 300);
    await pause(200);
    assert.equal(filterEvents('units').length, 1);
    await waitFor(() => filterEvents('units').length >= 2, 'the heartbeat');
    assert.deepEqual(
      filterEvents('units').map((e) => e.params?.units[0].seq),
      [0, 1],
    );
  });

  it('sends nothing for a screen that does not change when the heartbeat is off', async () => {
    const {driver, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await pause(200);
    assert.equal(filterEvents('units').length, 1);
  });

  it('sends the picture again to a client that subscribes later', async () => {
    const {driver, helper, filterEvents} = setup(false);
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await pause(100);
    driver.bidiEventSubs = {[MODULE]: ['']};
    await waitFor(() => filterEvents('units').length === 1, 'the unit for the new client');
    assert.ok(helper.screenshots.length >= 2);
  });

  it('tells the clients the size with the first picture, as the Android drivers do, and when it changes', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    assert.deepEqual(
      {...filterEvents('formatChanged')[0].params, streamId: undefined},
      {streamId: undefined, width: 640, height: 480},
    );
    helper.takeJpeg = () => createFakeJpeg(480, 640);
    await waitFor(() => filterEvents('formatChanged').length === 2, 'the new format');
    assert.deepEqual(
      {...filterEvents('formatChanged')[1].params, streamId: undefined},
      {streamId: undefined, width: 480, height: 640},
    );
  });

  it('reports the units that the client skipped in the next one', async () => {
    const {driver, helper, filterEvents, events} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => events.length > 1, 'a unit');
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 4});
    const before = filterEvents('units').length;
    await waitFor(() => filterEvents('units').length > before, 'the next unit');
    assert.equal(filterEvents('units')[before].params?.dropped, 4);
    assert.equal(filterEvents('units')[before + 1]?.params?.dropped ?? 0, 0);
  });

  it('neither takes pictures nor sends any for a subscription that is for one context only', async () => {
    const {driver, helper, filterEvents} = setup();
    driver.bidiEventSubs = {[MODULE]: ['webview-1']}; // the units have no context, so they do not reach it
    await driver.linuxStartMediaStream('jpeg', 30);
    await pause(150);
    assert.equal(helper.screenshots.length, 1, 'only the first picture, which proves that the screen can be taken');
    assert.equal(filterEvents('units').length, 0);
    assert.equal(filterEvents('started').length, 0);
  });

  it('counts a subscription for all contexts among others, and one to the whole module', async () => {
    const {driver, helper, filterEvents} = setup();
    driver.bidiEventSubs = {[MODULE]: ['webview-1', '']};
    await driver.linuxStartMediaStream('jpeg', 30, undefined, undefined, undefined, 0);
    await waitFor(() => filterEvents('units').length === 1, 'the unit');
    driver.bidiEventSubs = {[`${MODULE}.units`]: ['']};
    await pause(100);
    assert.ok(helper.screenshots.length > 2, 'the pictures go on for a subscription to the event alone');
  });

  it('slows the loop down while Appium skips the units, also when a picture takes longer than the interval', async () => {
    const {driver, helper} = setup();
    helper.delayMs = 100; // six times the interval of 60 pictures per second
    await driver.linuxStartMediaStream('jpeg', 60, undefined, undefined, undefined, 0);
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 1});
    const before = helper.screenshots.length;
    await pause(1300);
    // A cycle is at least four times a picture, 400 ms: about three pictures, not the ten that it would be
    assert.ok(helper.screenshots.length - before <= 4, String(helper.screenshots.length - before));
  });

  it('probes with the unchanged picture now and then while Appium skips the units, and stops after it recovered', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 60, undefined, undefined, undefined, 0);
    await pause(100);
    assert.equal(filterEvents('units').length, 1);
    const picture = helper.screenshots.length;
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'dropping', dropped: 2});
    // Appium learns that the client reads again from a unit that it is offered, and the last one may have been skipped
    await waitFor(() => filterEvents('units').length >= 2, 'the probe', 4000);
    assert.equal(filterEvents('units').length, 2, 'one probe, not one picture per tick');
    assert.ok(helper.screenshots.length > picture);
    driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state: 'recovered', dropped: 2});
    await pause(150);
    const settled = filterEvents('units').length;
    await pause(150);
    assert.equal(filterEvents('units').length, settled, 'an unchanged picture is not sent when nobody misses it');
  });

  it('does not keep the pictures that it has taken', async () => {
    const {driver, helper} = setup();
    // The recorder keeps what is sent, which would be what this looks for
    driver.eventEmitter.removeAllListeners('bidiEvent');
    let n = 0;
    helper.takeJpeg = () => Buffer.concat([createFakeJpeg(640, 480, n++), Buffer.alloc(512 * 1024)]);
    const collect = () => {
      collectGarbage();
      return process.memoryUsage().arrayBuffers;
    };
    const before = collect();
    await driver.linuxStartMediaStream('jpeg', 60);
    await waitFor(() => helper.screenshots.length >= 60, 'sixty pictures', 10_000);
    const held = collect() - before;
    // Sixty pictures of half a megabyte are 30 MB, which a stream that keeps them until it ends would hold
    assert.ok(held < 10 * 1024 * 1024, `${Math.round(held / 1024 / 1024)} MB of pictures are still held`);
  });

  it('reports the units that were skipped once, however often Appium repeats the count of the episode', async () => {
    const {driver, helper, filterEvents} = setup();
    let n = 0;
    helper.takeJpeg = () => createFakeJpeg(640, 480, n++);
    await driver.linuxStartMediaStream('jpeg', 30);
    await waitFor(() => filterEvents('units').length > 0, 'a unit');
    const emit = (state: string, dropped: number) =>
      driver.eventEmitter.emit('bidiBackpressure', {method: `${MODULE}.units`, state, dropped});
    const before = filterEvents('units').length;
    emit('dropping', 3);
    emit('recovered', 3);
    await waitFor(() => filterEvents('units').length >= before + 3, 'three more units');
    const reported = filterEvents('units')
      .slice(before)
      .map((e) => e.params?.dropped);
    assert.equal(
      reported.reduce((sum, d) => sum + d, 0),
      3,
      JSON.stringify(reported),
    );
  });

  it('stops at once, although a picture is still being taken', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    helper.takeJpeg = () => {
      throw new Error('unused');
    };
    let release: (b: Buffer) => void = () => {};
    const hung = new Promise<Buffer>((resolve) => (release = resolve));
    Object.assign(driver, {
      helper: {screenshotJpeg: async () => await hung},
    });
    await pause(80); // the loop is waiting for a picture that does not come
    const begun = Date.now();
    await driver.streams.stopAll();
    assert.ok(Date.now() - begun < 500, 'the stop waited for the picture');
    assert.equal(filterEvents('ended').length, 1);
    release(createFakeJpeg());
  });

  it('answers a start that the end of the session overtakes with no such driver', async () => {
    const {driver, helper} = setup();
    helper.delayMs = 50;
    const starting = driver.linuxStartMediaStream();
    await pause(10);
    await driver.streams.stopAll();
    await assert.rejects(starting, errors.NoSuchDriverError);
  });

  it('lowers more pictures per second than 60 to 60, as the Android drivers do', async () => {
    const {driver, helper} = setup();
    await driver.linuxStartMediaStream('jpeg', 120);
    await pause(200);
    // 60 per second is one picture per 16.7 ms: far fewer than 120 per second would take, whatever the fake costs
    assert.ok(helper.screenshots.length <= 20, String(helper.screenshots.length));
  });

  it('refuses a stream while another runs, and allows one after it was stopped', async () => {
    const {driver, filterEvents} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await assert.rejects(driver.linuxStartMediaStream(), errors.InvalidArgumentError);
    await driver.linuxStopMediaStream(streamId);
    assert.deepEqual(filterEvents('ended')[0].params, {streamId, reason: 'stopped'});
    const next = await driver.linuxStartMediaStream();
    assert.notEqual(next.streamId, streamId);
  });

  it('lets two starts at once through only once', async () => {
    const {driver} = setup();
    const results = await Promise.allSettled([driver.linuxStartMediaStream(), driver.linuxStartMediaStream()]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  });

  it('stops a stream again without error, but not an id that it does not know', async () => {
    const {driver} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await driver.linuxStopMediaStream(streamId);
    await driver.linuxStopMediaStream(streamId);
    await assert.rejects(driver.linuxStopMediaStream('nope'), /Unknown media stream id/);
  });

  it('ends the streams with the session', async () => {
    const {driver, filterEvents} = setup();
    const {streamId} = await driver.linuxStartMediaStream();
    await driver.streams.stopAll();
    assert.deepEqual(filterEvents('ended')[0].params, {streamId, reason: 'session ended'});
    await assert.rejects(driver.linuxStartMediaStream(), errors.NoSuchDriverError);
  });

  it('survives a picture that fails, and ends after repeated failures', async () => {
    const {driver, helper, filterEvents} = setup();
    await driver.linuxStartMediaStream('jpeg', 30);
    let calls = 0;
    helper.takeJpeg = () => {
      // The compositor has a glitch, then recovers
      if (calls++ < 2) {
        throw new Error('glitch');
      }
      return createFakeJpeg(640, 480, 9);
    };
    await waitFor(() => filterEvents('units').length >= 2, 'a unit after the glitch');
    assert.equal(filterEvents('ended').length, 0);

    helper.takeJpeg = () => {
      throw new Error('the screen is gone');
    };
    await waitFor(() => filterEvents('ended').length === 1, 'the end');
    assert.match(String(filterEvents('ended')[0].params?.reason), /^error: .*the screen is gone/);
  });

  it('does not keep a stream whose first picture failed', async () => {
    const {driver, helper} = setup();
    helper.takeJpeg = () => {
      throw new Error('no way');
    };
    await assert.rejects(driver.linuxStartMediaStream(), /no way/);
    helper.takeJpeg = () => createFakeJpeg();
    await driver.linuxStartMediaStream();
  });

  it('refuses options that are invalid before it touches the screen', async () => {
    const {driver, helper} = setup();
    const bad: [string, ...unknown[]][] = [
      ['video'],
      ['jpeg', 0],
      ['jpeg', 0.5],
      ['jpeg', 1.5],
      ['jpeg', '5'],
      ['jpeg', 5, 0],
      ['jpeg', 5, 101],
      ['jpeg', 5, 80, 0],
      ['jpeg', 5, 80, 101],
      ['jpeg', 5, 80, 100, undefined, 99],
      ['jpeg', 5, 80, 100, undefined, 60_001],
      ['jpeg', 5, 80, 100, undefined, -1],
    ];
    for (const args of bad) {
      await assert.rejects(
        (driver.linuxStartMediaStream as (...a: unknown[]) => Promise<unknown>).apply(driver, args),
        errors.InvalidArgumentError,
        JSON.stringify(args),
      );
    }
    assert.equal(helper.screenshots.length, 0);
  });

  it('says what fps may be, without the limit of the implementation', async () => {
    const {driver} = setup();
    await assert.rejects(
      driver.linuxStartMediaStream('jpeg', 0),
      /'fps' must be a positive integer, and more than 60 is lowered to 60, got '0'/,
    );
  });

  it('refuses a display that does not exist, and lists the ones that do', async () => {
    const {driver, helper} = setup();
    helper.displays = [];
    await assert.rejects(driver.linuxStartMediaStream('jpeg', 5, 80, 100, 'HDMI-9'), /There is no display 'HDMI-9'/);
  });

  it('needs a helper that speaks JPEG', async () => {
    const {driver, helper} = setup();
    helper.protocol = JPEG_PROTOCOL - 1;
    await assert.rejects(driver.linuxStartMediaStream(), errors.UnsupportedOperationError);
  });

  it('is a command that clients can call by name', async () => {
    const {LinuxDriver} = await import('../../lib/driver.js');
    const map = LinuxDriver.executeMethodMap as Record<string, {command: string; params: unknown}>;
    assert.equal(map['linux: startMediaStream'].command, 'linuxStartMediaStream');
    assert.deepEqual(map['linux: stopMediaStream'].params, {required: ['streamId']});
  });
});
