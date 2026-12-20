import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {HelperClient, HelperRequestError, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_INTERNAL, ERROR_INVALID_PARAMS, ERROR_NOT_FOUND, ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';

interface Screenshot {
  backend: string;
  png: string;
}

interface JpegScreenshot {
  backend: string;
  jpeg: string;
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

  const takeJpeg = async (params: object = {}): Promise<Buffer> => {
    const {backend, jpeg} = await helper.request<JpegScreenshot>('capture.screenshot', {format: 'jpeg', ...params});
    assert.equal(backend, 'kwin');
    return Buffer.from(jpeg, 'base64');
  };
  /** The size from the first start-of-frame marker of a JPEG */
  const readJpegSize = (jpeg: Buffer) => {
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], 'not a JPEG');
    for (let at = 2; at + 9 < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) {
      const marker = jpeg[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return {width: jpeg.readUInt16BE(at + 7), height: jpeg.readUInt16BE(at + 5)};
      }
    }
    throw new Error('no frame header in the JPEG');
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

  it('takes the screen as a JPEG that is as large as its PNG', async (t) => {
    if (unavailable) {
      return t.skip(unavailable);
    }
    assert.deepEqual(readJpegSize(await takeJpeg()), readPngSize((await take()).png));
  });

  it('takes an area as a JPEG, scaled by the percentage, and smaller for a lower quality', async (t) => {
    if (unavailable) {
      return t.skip(unavailable);
    }
    const area = {x: 0, y: 0, width: 400, height: 300};
    assert.deepEqual(readJpegSize(await takeJpeg({area})), {width: 400, height: 300});
    assert.deepEqual(readJpegSize(await takeJpeg({area, scale: 50})), {width: 200, height: 150});
    const sharp = await takeJpeg({area, quality: 95});
    const coarse = await takeJpeg({area, quality: 10});
    assert.ok(coarse.length <= sharp.length, `${coarse.length} bytes at quality 10, ${sharp.length} at 95`);
  });

  it('sends each kind of target in a form that KWin accepts', async () => {
    // An area, a window that does not exist and the whole screen: a request that KWin cannot read is answered with
    // an internal error, while the others are taken, refused as unavailable, or answered with a missing window
    const requests = [
      {},
      {area: {x: 0, y: 0, width: 40, height: 20}},
      {window: '{00000000-0000-0000-0000-000000000000}'},
    ];
    for (const params of requests) {
      const code = await helper.request('capture.screenshot', params).then(
        () => 0,
        (e: unknown) => (e instanceof HelperRequestError ? e.code : -1),
      );
      assert.ok(
        [0, ERROR_UNAVAILABLE, ERROR_NOT_FOUND].includes(code),
        `${JSON.stringify(params)} was answered with ${code}, not ${ERROR_INTERNAL} or ${ERROR_INVALID_PARAMS}`,
      );
    }
  });

  it('reports a session that cannot take screenshots as unavailable, with the reason', async (t) => {
    if (!unavailable) {
      return t.skip('screenshots work here');
    }
    assert.match(unavailable, /KWin/);
  });
});
