import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  ScreenStreamer,
  StreamUnavailableError,
  createStreamerLauncher,
  resolveStreamerPath,
} from '../../lib/helper/index.js';
import type {ScreenStreamHandle, StreamedUnit} from '../../lib/helper/index.js';

const log = {debug() {}, info() {}, warn() {}, error() {}} as any;

/** The size from the first start-of-frame marker of a JPEG */
function readJpegSize(jpeg: Buffer): {width: number; height: number} {
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], 'not a JPEG');
  for (let at = 2; at + 9 < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) {
    const marker = jpeg[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return {width: jpeg.readUInt16BE(at + 7), height: jpeg.readUInt16BE(at + 5)};
    }
  }
  throw new Error('no frame header in the JPEG');
}

// KWin streams only to a program that its desktop file lists for `zkde_screencast_unstable_v1` (or that the session lets
// in), and only if it can render to an image, which the test containers cannot (no OpenGL): the test skips there
describe(
  'streaming the screen on KWin',
  {timeout: 60_000, skip: resolveStreamerPath() ? false : 'the streamer is not built'},
  () => {
    const wait = async (condition: () => boolean, what: string) => {
      for (let i = 0; i < 100 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(condition(), `no ${what} within 10 s`);
    };

    it('streams JPEG pictures of an area, can be paused, and stops', async (t) => {
      const units: StreamedUnit[] = [];
      const sizes: {width: number; height: number}[] = [];
      let handle: ScreenStreamHandle;
      try {
        handle = await new ScreenStreamer(createStreamerLauncher(() => log)).open(
          {area: {x: 0, y: 0, width: 640, height: 480}, video: {codec: 'jpeg', fps: 10}},
          {onUnit: (u) => units.push(u), onFormat: (f) => sizes.push(f), onEnded: () => {}},
        );
      } catch (e) {
        if (e instanceof StreamUnavailableError) {
          return t.skip(e.message);
        }
        throw e;
      }
      try {
        assert.equal(handle.info.source, 'kwin');
        await wait(() => units.length > 0, 'picture');
        assert.equal(units[0].track, 'jpeg');
        assert.equal(units[0].key, true);
        assert.deepEqual(readJpegSize(units[0].data), {width: handle.info.width, height: handle.info.height});
        assert.deepEqual(sizes[0], {track: 'jpeg', width: handle.info.width, height: handle.info.height});

        await handle.setActive(false);
        await new Promise((resolve) => setTimeout(resolve, 500)); // what was on its way
        const paused = units.length;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assert.equal(units.length, paused, 'a paused stream makes no pictures');
        await handle.setActive(true);
      } finally {
        await handle.stop();
      }
    });
  },
);
