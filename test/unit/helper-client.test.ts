import assert from 'node:assert/strict';
import {chmodSync, mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';

import {HelperClient, HelperRequestError, getPrebuiltHelperPath, resolveHelperPath} from '../../lib/helper/client.js';
import {ERROR_METHOD_NOT_FOUND} from '../../lib/helper/protocol.js';

// A stand-in helper implementing the same line protocol as native/src/main.rs
const FAKE_HELPER = `
const rl = require('node:readline').createInterface({input: process.stdin});
rl.on('line', (line) => {
  const {id, method} = JSON.parse(line);
  if (method === 'ping') return console.log(JSON.stringify({id, result: {pong: true}}));
  if (method === 'version') return console.log(JSON.stringify({id, result: {version: '9.9.9', protocol: 1}}));
  if (method === 'die') process.exit(3);
  if (method === 'noise') console.log('not json');
  console.log(JSON.stringify({id, error: {code: -32601, message: 'nope'}}));
});
`;

const LOG = {debug() {}, warn() {}} as unknown as AppiumLogger;
const startHelper = () => HelperClient.start(process.execPath, LOG, ['-e', FAKE_HELPER]);

describe('HelperClient', () => {
  it('matches responses to requests', async () => {
    const client = startHelper();
    try {
      const [a, b] = await Promise.all([client.info(), client.request('ping')]);
      assert.deepEqual(a, {version: '9.9.9', protocol: 1});
      assert.deepEqual(b, {pong: true});
    } finally {
      await client.stop();
    }
  });

  it('turns error responses into exceptions', async () => {
    const client = startHelper();
    try {
      await assert.rejects(
        client.request('input.click'),
        (e: unknown) =>
          e instanceof HelperRequestError &&
          e.code === ERROR_METHOD_NOT_FOUND &&
          /nope \(helper error -32601\)/.test(e.message),
      );
    } finally {
      await client.stop();
    }
  });

  it('ignores non-JSON noise on stdout', async () => {
    const client = startHelper();
    try {
      await assert.rejects(client.request('noise'), /nope/);
      await client.ping();
    } finally {
      await client.stop();
    }
  });

  it('fails pending requests when the helper dies', async () => {
    const client = startHelper();
    await assert.rejects(client.request('die'), /exited unexpectedly \(code 3/);
    await assert.rejects(client.ping(), /not running/);
  });

  it('stops cleanly', async () => {
    const client = startHelper();
    await client.ping();
    await client.stop();
    await client.stop();
  });
});

describe('helper lookup', () => {
  it('puts the prebuilt binary under prebuilds/<platform>-<arch>', () => {
    assert.match(getPrebuiltHelperPath('linux', 'arm64'), /[\\/]prebuilds[\\/]linux-arm64[\\/]appium-linux-helper$/);
    assert.match(getPrebuiltHelperPath(), new RegExp(`prebuilds[\\\\/]${process.platform}-${process.arch}[\\\\/]`));
  });

  it('prefers the explicit path over the environment variable', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'helper-'));
    const explicit = path.join(dir, 'explicit');
    const fromEnv = path.join(dir, 'env');
    for (const file of [explicit, fromEnv]) {
      writeFileSync(file, '#!/bin/sh\n');
      chmodSync(file, 0o755);
    }
    const previous = process.env.APPIUM_LINUX_HELPER;
    process.env.APPIUM_LINUX_HELPER = fromEnv;
    try {
      assert.equal(resolveHelperPath(explicit), explicit);
      assert.equal(resolveHelperPath(path.join(dir, 'missing')), fromEnv);
    } finally {
      if (previous === undefined) {
        delete process.env.APPIUM_LINUX_HELPER;
      } else {
        process.env.APPIUM_LINUX_HELPER = previous;
      }
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('leaves the permissions of a user-supplied path alone', {skip: process.platform === 'win32'}, () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'helper-'));
    const file = path.join(dir, 'helper');
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, 0o644);
    try {
      assert.equal(resolveHelperPath(file), file);
      assert.equal(statSync(file).mode & 0o111, 0);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('reports a helper that cannot be started', async () => {
    const client = HelperClient.start(path.join(os.tmpdir(), 'no-such-helper-binary'), LOG);
    await assert.rejects(async () => await client.ping(), /Cannot run the helper|not running/);
    await client.stop();
  });

  it('ignores messages that are not responses', async () => {
    const script = `process.stdin.on('data', () => { console.log('null'); console.log('7'); console.log('{"id":1,"result":1}'); });`;
    const client = HelperClient.start(process.execPath, LOG, ['-e', script]);
    try {
      assert.equal(await client.request('x'), 1);
    } finally {
      await client.stop();
    }
  });
});
