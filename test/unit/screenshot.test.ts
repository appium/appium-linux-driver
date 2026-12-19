import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {errors} from 'appium/driver.js';

import {HelperRequestError} from '../../lib/helper/client.js';
import {CAPTURE_PROTOCOL, ERROR_INTERNAL, ERROR_NOT_FOUND, ERROR_UNAVAILABLE} from '../../lib/helper/protocol.js';
import {FakeHelper} from '../helpers/fake-helper.js';
import {createRef} from '../helpers/fake-transport.js';
import {createDriver, createHelper} from '../helpers/mouse-session.js';

const registerElement = (driver: ReturnType<typeof createDriver>, path: string) =>
  driver.elements.register(createRef(path));

const MONITORS = [
  {
    id: 'DP-1',
    name: 'DP-1',
    rect: {x: 0, y: 0, width: 2048, height: 1152},
    pixelWidth: 2048,
    pixelHeight: 1152,
    scale: 1,
    primary: false,
  },
  {
    id: 'DP-2',
    name: 'DP-2',
    rect: {x: 2048, y: 0, width: 1280, height: 720},
    pixelWidth: 1600,
    pixelHeight: 900,
    scale: 1.25,
    primary: true,
  },
];

describe('linux: screenshots', () => {
  it('takes the area of each display and says which one is primary', async () => {
    const helper = createHelper();
    helper.displays = MONITORS;
    const shots = await createDriver(helper).linuxTakeScreenshots();
    assert.deepEqual(shots, [
      {id: 'DP-1', primary: false, payload: 'iVBORw=='},
      {id: 'DP-2', primary: true, payload: 'iVBORw=='},
    ]);
    assert.deepEqual(helper.screenshots, [{area: MONITORS[0].rect}, {area: MONITORS[1].rect}]);
  });

  it('takes one display by its id', async () => {
    const helper = createHelper();
    helper.displays = MONITORS;
    const shots = await createDriver(helper).linuxTakeScreenshots('DP-2');
    assert.deepEqual(
      shots.map((s) => s.id),
      ['DP-2'],
    );
    assert.deepEqual(helper.screenshots, [{area: MONITORS[1].rect}]);
  });

  it('refuses an unknown display and names the known ones, without taking a picture', async () => {
    const helper = createHelper();
    helper.displays = MONITORS;
    const driver = createDriver(helper);
    await assert.rejects(async () => await driver.linuxTakeScreenshots('HDMI-9'), /'HDMI-9'.*'DP-1', 'DP-2'/);
    await assert.rejects(async () => await driver.linuxTakeScreenshots(1 as any), errors.InvalidArgumentError);
    assert.deepEqual(helper.screenshots, []);
  });

  it('says that there are no displays when the helper lists none', async () => {
    const helper = createHelper();
    await assert.rejects(async () => await createDriver(helper).linuxTakeScreenshots('DP-1'), /The displays are: none/);
    assert.deepEqual(await createDriver(helper).linuxTakeScreenshots(), []);
  });

  it('is an extension command that the driver knows', async () => {
    const {executeMethodMap} = await import('../../lib/execute-method-map.js');
    assert.equal(executeMethodMap['linux: screenshots'].command, 'linuxTakeScreenshots');
  });

  it('reports a session without a way to list displays as unsupported', async () => {
    const helper = new FakeHelper(new HelperRequestError('no Wayland display', ERROR_UNAVAILABLE));
    await assert.rejects(
      async () => await createDriver(helper).linuxTakeScreenshots(),
      errors.UnsupportedOperationError,
    );
  });
});

describe('screenshots', () => {
  it('takes the whole screen without an area', async () => {
    const helper = createHelper();
    const png = await createDriver(helper).getScreenshot();
    assert.equal(png, 'iVBORw==');
    assert.deepEqual(helper.screenshots, [{}]);
  });

  it('takes the area that an element covers: its window, then its place in it', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.getElementScreenshot(registerElement(driver, '/button'));
    // The window content starts at (100, 50); the button is 40x20 at (10, 20) of it
    assert.deepEqual(helper.screenshots, [{area: {x: 110, y: 70, width: 40, height: 20}}]);
  });

  it('measures an element from the window that contains it', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await driver.getElementScreenshot(registerElement(driver, '/button2'));
    assert.deepEqual(helper.screenshots, [{area: {x: 710, y: 420, width: 40, height: 20}}]);
  });

  it('takes in the pixels that a fractional element touches', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    driver.atspi!.getExtents = async () => ({x: 10.5, y: 20.25, width: 40, height: 20});
    await driver.getElementScreenshot(registerElement(driver, '/button'));
    // 110.5 .. 150.5 and 70.25 .. 90.25
    assert.deepEqual(helper.screenshots, [{area: {x: 110, y: 70, width: 41, height: 21}}]);
  });

  it('refuses an element without a size', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    driver.atspi!.getExtents = async () => ({x: 10, y: 20, width: 0, height: 20});
    await assert.rejects(
      async () => await driver.getElementScreenshot(registerElement(driver, '/button')),
      errors.UnableToCaptureScreen,
    );
    assert.deepEqual(helper.screenshots, []);
  });

  it('refuses an element of a menu, which the compositor does not know as a window', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    await assert.rejects(
      async () => await driver.getElementScreenshot(registerElement(driver, '/item')),
      errors.UnsupportedOperationError,
    );
  });

  it('takes the current window by its id in the compositor', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    assert.equal(await driver.linuxTakeWindowScreenshot(), 'iVBORw==');
    assert.deepEqual(helper.screenshots, [{window: '{1}'}]);
  });

  it('takes the window that was selected', async () => {
    const helper = createHelper();
    const driver = createDriver(helper);
    const handles = await driver.getWindowHandles();
    await driver.setWindow(handles[1]);
    await driver.linuxTakeWindowScreenshot();
    assert.deepEqual(helper.screenshots, [{window: '{2}'}]);
  });

  it('reports a window that is gone', async () => {
    const helper = createHelper();
    const request = helper.request.bind(helper);
    helper.request = async (method, params) => {
      if (method === 'capture.screenshot') {
        throw new HelperRequestError('window {1} no longer exists', ERROR_NOT_FOUND);
      }
      return await request(method, params);
    };
    const driver = createDriver(helper);
    await assert.rejects(async () => await driver.linuxTakeWindowScreenshot(), errors.NoSuchWindowError);
  });

  it('reports a session without a capture channel as unsupported', async () => {
    const helper = new FakeHelper(new HelperRequestError('no way to take screenshots', ERROR_UNAVAILABLE));
    await assert.rejects(async () => await createDriver(helper).getScreenshot(), errors.UnsupportedOperationError);
  });

  it('reports a failure of the compositor as unable to capture the screen', async () => {
    const helper = new FakeHelper(new HelperRequestError('KWin cancelled the screenshot', ERROR_INTERNAL));
    await assert.rejects(async () => await createDriver(helper).getScreenshot(), errors.UnableToCaptureScreen);
  });

  it('reports an answer without an image as unable to capture the screen', async () => {
    const helper = createHelper();
    const request = helper.request.bind(helper);
    helper.request = async (method, params) =>
      method === 'capture.screenshot' ? ({} as never) : await request(method, params);
    await assert.rejects(async () => await createDriver(helper).getScreenshot(), errors.UnableToCaptureScreen);
  });

  it('reports a helper that is too old as unsupported', async () => {
    const helper = createHelper();
    helper.protocol = CAPTURE_PROTOCOL - 1;
    await assert.rejects(async () => await createDriver(helper).getScreenshot(), errors.UnsupportedOperationError);
  });
});
