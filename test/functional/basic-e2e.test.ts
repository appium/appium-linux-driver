import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {remote} from 'webdriverio';
import type {Browser} from 'webdriverio';

import {HOST, PORT, TEST_APP, TEST_TIMEOUT} from '../utils.js';

const CAPS = {
  platformName: 'linux',
  'appium:automationName': 'Linux',
  'appium:appPath': TEST_APP,
};

describe('LinuxDriver - basic', {timeout: TEST_TIMEOUT}, () => {
  let driver: Browser | null = null;

  beforeEach(async () => {
    driver = await remote({hostname: HOST, port: PORT, capabilities: CAPS, logLevel: 'error'});
  });

  afterEach(async () => {
    if (driver) {
      try {
        await driver.deleteSession();
      } finally {
        driver = null;
      }
    }
  });

  it('should retrieve the accessibility tree as xml source', async () => {
    const source = await driver!.getPageSource();
    assert.ok(source.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.match(source, /<application /);
    assert.match(source, /accessibility-id="calc_7_button"/);
  });

  it('should find elements with every locator strategy', async () => {
    const byId = await driver!.$('~calc_7_button');
    assert.ok(await byId.isExisting());
    assert.equal(await byId.getAttribute('name'), '7');
    const byXpath = await driver!.$('//button[@name="7"]');
    assert.ok(await byXpath.isDisplayed());
    const buttons = await driver!.$$('class name:button');
    assert.ok(buttons.length >= 10, `expected at least 10 buttons, got ${buttons.length}`);
  });

  it('should click through the accessibility action', async () => {
    for (const id of ['calc_7_button', 'calc_add_button', 'calc_3_button']) {
      await (await driver!.$(`~${id}`)).click();
    }
    const expression = await driver!.$('~source_view');
    await driver!.waitUntil(async () => (await expression.getText()) === '7+3', {timeout: 3000, interval: 20});
  });

  it('should scope lookups to an element', async () => {
    const window = await driver!.$('~MathWindow');
    const scoped = await window.$$('class name:button');
    assert.ok(scoped.length >= 10);
  });

  it('should report a missing element', async () => {
    await driver!.setTimeout({implicit: 0});
    const missing = await driver!.$('~no_such_id');
    assert.equal(await missing.isExisting(), false);
  });

  it('should return a window-relative rect', async () => {
    const {width, height} = await (await driver!.$('~calc_7_button')).getSize();
    assert.ok(width > 0 && height > 0);
  });

  it('should expose the window of the app', async () => {
    const handles = await driver!.getWindowHandles();
    assert.ok(handles.length >= 1);
    assert.ok(handles.includes(await driver!.getWindowHandle()));
    await driver!.switchToWindow(handles[0]);
    assert.ok((await driver!.getWindowSize()).width > 0);
    await assert.rejects(async () => await driver!.switchToWindow('no-such-window'));
  });

  it('should list the applications on the accessibility bus', async () => {
    const apps = (await driver!.executeScript('linux: listApplications', [])) as Array<{name: string; pid: number}>;
    assert.ok(apps.some((a) => a.name === 'gnome-calculator'));
  });
});
