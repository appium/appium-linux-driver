import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {AppiumLogger} from '@appium/types';

import {HelperClient} from '../../lib/helper/client.js';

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
const start = () => HelperClient.start(process.execPath, LOG, ['-e', FAKE_HELPER]);

describe('HelperClient', () => {
  it('matches responses to requests', async () => {
    const client = start();
    try {
      const [a, b] = await Promise.all([client.info(), client.request('ping')]);
      assert.deepEqual(a, {version: '9.9.9', protocol: 1});
      assert.deepEqual(b, {pong: true});
    } finally {
      await client.stop();
    }
  });

  it('turns error responses into exceptions', async () => {
    const client = start();
    try {
      await assert.rejects(client.request('input.click'), /nope \(helper error -32601\)/);
    } finally {
      await client.stop();
    }
  });

  it('ignores non-JSON noise on stdout', async () => {
    const client = start();
    try {
      await assert.rejects(client.request('noise'), /nope/);
      await client.ping();
    } finally {
      await client.stop();
    }
  });

  it('fails pending requests when the helper dies', async () => {
    const client = start();
    await assert.rejects(client.request('die'), /exited unexpectedly \(code 3/);
    await assert.rejects(client.ping(), /not running/);
  });

  it('stops cleanly', async () => {
    const client = start();
    await client.ping();
    await client.stop();
    await client.stop();
  });
});
