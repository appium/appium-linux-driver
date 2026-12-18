import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';

interface Screenshot {
  backend: string;
  png: string;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// KWin's ScreenShot2 needs a compositor that renders to an image and a client that it trusts. The test containers
// have neither (no OpenGL, no desktop file), so the tests skip there; on a session that has them they run.
describe('screenshots on KWin', {timeout: 60_000}, () => {
  let helper: HelperClient;
  let unavailable: string | null = null;

  const take = async (area?: object): Promise<Screenshot> =>
    await helper.request<Screenshot>('capture.screenshot', area ? {area} : {});
  const readPngSize = (png: string) => {
    const bytes = Buffer.from(png, 'base64');
    assert.deepEqual([...bytes.subarray(0, 8)], PNG_SIGNATURE);
    return {width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20)};
  };

  before(async () => {
    const path = resolveHelperPath();
    assert.ok(path, 'build the helper first (npm run build:helper), or point APPIUM_LINUX_HELPER to a build');
    helper = HelperClient.start(path, {debug() {}, warn() {}} as any);
    try {
      await take();
    } catch (e) {
      if (!(e instanceof HelperRequestError && e.code === ERROR_UNAVAILABLE)) {
        throw e;
      }
      unavailable = e.message;
    }
  });

  after(async () => await helper?.stop());

  it('takes the whole screen', async (t) => {
    if (unavailable) {
      return t.skip(unavailable);
    }
    const {backend, png} = await take();
    assert.equal(backend, 'kwin');
    const {width, height} = readPngSize(png);
    assert.ok(width > 0 && height > 0);
  });

  it('takes an area of the screen', async (t) => {
    if (unavailable) {
      return t.skip(unavailable);
    }
    assert.deepEqual(readPngSize((await take({x: 10, y: 20, width: 300, height: 200})).png), {width: 300, height: 200});
  });

  it('reports a session that cannot take screenshots as unavailable, with the reason', async (t) => {
    if (!unavailable) {
      return t.skip('screenshots work here');
    }
    assert.match(unavailable, /KWin/);
  });
});
