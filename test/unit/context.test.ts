import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {after, describe, it} from 'node:test';

import {withTimeout} from 'asyncbox';

import {linuxLaunchApp} from '../../lib/commands/applications.js';
import {execute} from '../../lib/commands/execute.js';
import {LinuxDriver} from '../../lib/driver.js';
import {pickWebviewPort, releaseWebviewPort, setDebuggingPort} from '../../lib/webviews/launch.js';
import {getChromedriverOpts} from '../../lib/webviews/session.js';

const log = {warn: () => {}, debug: () => {}} as any;

const servers: ReturnType<typeof createServer>[] = [];

/** A debugging endpoint of an app; `version` and `list` are what it answers; returns its port */
async function serveCdp(list: unknown, version: unknown = {Browser: 'Chrome/150.0.0.1'}): Promise<number> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/json/version' ? version : list));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** A driver whose app exposes the debugging endpoint of `port` */
async function createDriver(opts: Record<string, unknown> = {webviewEnabled: true}, port?: number) {
  const driver = new LinuxDriver({} as any);
  driver.opts = {...opts, ...(port ? {webviewDevtoolsPort: port} : {})} as any;
  driver.log.debug = () => {};
  await driver.webviews.prepare(false);
  return driver;
}

/** Makes the fake the Chromedriver of the selected web view */
function select(driver: LinuxDriver, cd: unknown, pageId = 'A') {
  Object.assign(driver.webviews, {chromedriver: cd, pageId});
}

function createFakeChromedriver(calls: unknown[][] = [], stop: () => Promise<void> = async () => {}) {
  return {
    stop,
    jwproxy: {
      command: async (...args: unknown[]) => {
        calls.push(args);
        return [];
      },
    },
  } as any;
}

describe('web view contexts', () => {
  after(() => {
    for (const server of servers) {
      server.close();
    }
  });

  describe('pickWebviewPort', () => {
    it('does nothing when web views are disabled', async () => {
      assert.equal(await pickWebviewPort({}, true), null);
    });

    it('takes the requested port', async () => {
      assert.equal(await pickWebviewPort({webviewEnabled: true, webviewDevtoolsPort: 9333}, false), 9333);
    });

    it('picks a different port for each session', async () => {
      const ports: number[] = [];
      for (let i = 0; i < 10; i++) {
        ports.push((await pickWebviewPort({webviewEnabled: true}, false)) as number);
      }
      assert.equal(new Set(ports).size, ports.length);
      assert.ok(ports.every((port) => port >= 10_900 && port <= 11_000));
      ports.forEach(releaseWebviewPort);
    });

    it('does not pick a port that is in use', async () => {
      const busy = await serveCdp([]);
      const ports: number[] = [];
      for (let i = 0; i < 5; i++) {
        ports.push((await pickWebviewPort({webviewEnabled: true}, false)) as number);
      }
      assert.ok(!ports.includes(busy));
      ports.forEach(releaseWebviewPort);
    });

    it('requires the port for an app that may already run', async () => {
      await assert.rejects(pickWebviewPort({webviewEnabled: true}, true), /webviewDevtoolsPort/);
      assert.equal(await pickWebviewPort({webviewEnabled: true, webviewDevtoolsPort: 9555}, true), 9555);
    });

    it('rejects a port out of range', async () => {
      await assert.rejects(pickWebviewPort({webviewEnabled: true, webviewDevtoolsPort: 70000}, false), /port number/);
    });
  });

  describe('setDebuggingPort', () => {
    it('appends the flag and keeps the other arguments', () => {
      const args = ['-a'];
      assert.deepEqual(setDebuggingPort(args, 9333, log), ['-a', '--remote-debugging-port=9333']);
      assert.deepEqual(args, ['-a'], 'must not mutate the arguments');
      assert.deepEqual(setDebuggingPort(undefined, 9333, log), ['--remote-debugging-port=9333']);
    });

    it('replaces the flag of the user, and takes no value for it that is not part of it', () => {
      const args = ['--remote-debugging-port=1', '-a', '--remote-debugging-port', '/opt/app/main.js'];
      assert.deepEqual(setDebuggingPort(args, 9555, log), ['-a', '/opt/app/main.js', '--remote-debugging-port=9555']);
    });
  });

  describe('getContexts', () => {
    it('returns only NATIVE_APP when web views are disabled', async () => {
      assert.deepEqual(await (await createDriver({})).getContexts(), ['NATIVE_APP']);
    });

    it('lists the pages as WEBVIEW_<id>', async () => {
      const driver = await createDriver(
        undefined,
        await serveCdp([
          {id: 'A', type: 'page'},
          {id: 'W', type: 'service_worker'},
        ]),
      );
      assert.deepEqual(await driver.getContexts(), ['NATIVE_APP', 'WEBVIEW_A']);
    });

    it('does not list the pages of extensions', async () => {
      const driver = await createDriver(
        undefined,
        await serveCdp([
          {id: 'A', type: 'page', url: 'https://example.com/'},
          {id: 'X', type: 'page', url: 'chrome-extension://abc/popup.html'},
        ]),
      );
      assert.deepEqual(await driver.getContexts(), ['NATIVE_APP', 'WEBVIEW_A']);
    });

    it('lists only NATIVE_APP when the app has no debugging endpoint', async () => {
      assert.deepEqual(await (await createDriver(undefined, 1)).getContexts(), ['NATIVE_APP']);
    });

    it('ignores an endpoint that does not answer like a browser', async () => {
      const driver = await createDriver(undefined, await serveCdp({not: 'a list'}));
      assert.deepEqual(await driver.getContexts(), ['NATIVE_APP']);
    });

    it('lists the details of each web view', async () => {
      const driver = await createDriver(undefined, await serveCdp([{id: 'A', type: 'page', title: 'T'}]));
      assert.deepEqual(await driver.linuxGetContexts(), [
        {id: 'NATIVE_APP'},
        {id: 'WEBVIEW_A', type: 'page', title: 'T'},
      ]);
    });

    it('stops waiting for a web view at the given time', async () => {
      const driver = await createDriver(undefined, await serveCdp([]));
      assert.deepEqual(await withTimeout(driver.linuxGetContexts(600), 3000), [{id: 'NATIVE_APP'}]);
    });

    it('returns a web view that is there without waiting out the given time', async () => {
      const driver = await createDriver(undefined, await serveCdp([{id: 'A', type: 'page', title: 'T'}]));
      assert.deepEqual(await withTimeout(driver.linuxGetContexts(5000), 2000), [
        {id: 'NATIVE_APP'},
        {id: 'WEBVIEW_A', type: 'page', title: 'T'},
      ]);
    });

    it('rejects a wait that is not a non-negative number', async () => {
      const driver = await createDriver(undefined, await serveCdp([]));
      for (const wait of ['abc', -1, Number.NaN]) {
        await assert.rejects(driver.linuxGetContexts(wait as any), /waitForWebviewMs/);
      }
    });

    it('takes a numeric string for the wait', async () => {
      const driver = await createDriver(undefined, await serveCdp([]));
      assert.deepEqual(await driver.linuxGetContexts('0' as any), [{id: 'NATIVE_APP'}]);
    });

    it('requires webviewEnabled for the details', async () => {
      await assert.rejects(async () => await (await createDriver({})).linuxGetContexts(), /webviewEnabled/);
    });
  });

  describe('setContext', () => {
    it('rejects an unknown web view', async () => {
      const driver = await createDriver(undefined, await serveCdp([]));
      await assert.rejects(driver.setContext('WEBVIEW_X'), /Web view not found/);
    });

    it('rejects Microsoft Edge web views', async () => {
      const driver = await createDriver(
        undefined,
        await serveCdp([{id: 'A', type: 'page'}], {Browser: 'Edg/150.0.0.1'}),
      );
      await assert.rejects(driver.setContext('WEBVIEW_A'), /Edge/);
    });

    it('says that the debugging endpoint does not answer', async () => {
      const driver = await createDriver(undefined, 1);
      await assert.rejects(driver.setContext('WEBVIEW_X'), /Web view not found: WEBVIEW_X.*does not answer/);
    });

    it('switches to another page of the browser with the Chromedriver that runs', async () => {
      const driver = await createDriver(
        undefined,
        await serveCdp([
          {id: 'A', type: 'page'},
          {id: 'B', type: 'page'},
        ]),
      );
      const calls: unknown[][] = [];
      select(driver, {
        jwproxy: {
          command: async (...args: unknown[]) => {
            calls.push(args);
            return args[0] === '/window/handles' ? ['CDwindow-A', 'CDwindow-B'] : null;
          },
        },
        stop: async () => assert.fail('must keep running'),
      });
      await driver.setContext('WEBVIEW_B');
      assert.equal(await driver.getCurrentContext(), 'WEBVIEW_B');
      assert.deepEqual(calls, [
        ['/window/handles', 'GET'],
        ['/window', 'POST', {handle: 'CDwindow-B'}],
      ]);
    });

    it('does not start another Chromedriver for the web view that is selected', async () => {
      const driver = await createDriver(undefined, await serveCdp([{id: 'A', type: 'page'}]));
      let stopped = 0;
      select(
        driver,
        createFakeChromedriver([], async () => {
          stopped++;
        }),
      );
      await driver.setContext('WEBVIEW_A');
      assert.equal(stopped, 0);
      assert.equal(driver.proxyActive(), true);
    });

    it('requires webviewEnabled', async () => {
      await assert.rejects(async () => await (await createDriver({})).setContext('WEBVIEW_X'), /webviewEnabled/);
    });

    it('stops Chromedriver and goes back to AT-SPI on NATIVE_APP', async () => {
      const driver = await createDriver();
      let stopped = 0;
      select(
        driver,
        createFakeChromedriver([], async () => {
          stopped++;
        }),
      );
      assert.equal(await driver.getCurrentContext(), 'WEBVIEW_A');
      await driver.setContext('NATIVE_APP');
      assert.equal(stopped, 1);
      assert.equal(driver.proxyActive(), false);
      assert.equal(await driver.getCurrentContext(), 'NATIVE_APP');
    });

    it('keeps the current web view when the switch fails', async () => {
      const driver = await createDriver(
        {webviewEnabled: true, chromedriverExecutable: '/nonexistent/chromedriver'},
        await serveCdp([{id: 'B', type: 'page'}]),
      );
      let stopped = 0;
      select(
        driver,
        createFakeChromedriver([], async () => {
          stopped++;
        }),
      );
      await assert.rejects(driver.setContext('WEBVIEW_B'));
      assert.equal(await driver.getCurrentContext(), 'WEBVIEW_A');
      assert.equal(driver.proxyActive(), true);
      assert.equal(stopped, 0);
    });
  });

  describe('BiDi proxy', () => {
    const URL = 'ws://127.0.0.1:9515/session/abc';
    const forward = {webviewEnabled: true, chromedriverForwardBiDi: true, webSocketUrl: true};

    /** A driver with a selected web view whose Chromedriver has a BiDi socket */
    async function createProxiedDriver(opts: Record<string, unknown> = forward) {
      const driver = await createDriver(opts);
      select(driver, createFakeChromedriver());
      Object.assign(driver.webviews, {bidiUrl: URL});
      return driver;
    }

    it('has nothing to forward to while no web view is selected', async () => {
      const driver = await createDriver(forward);
      assert.equal(driver.bidiProxyUrl, null);
      assert.equal(driver.bidiProxyChannelKey, null);
    });

    it('forwards to the BiDi socket of the Chromedriver of the selected web view', async () => {
      const driver = await createProxiedDriver();
      assert.equal(driver.bidiProxyUrl, URL);
      assert.equal(driver.bidiProxyChannelKey, 'goog:channel');
    });

    it('does not forward unless the driver and the client ask for it', async () => {
      assert.equal((await createProxiedDriver({webviewEnabled: true, webSocketUrl: true})).bidiProxyUrl, null);
      assert.equal(
        (await createProxiedDriver({webviewEnabled: true, chromedriverForwardBiDi: true})).bidiProxyUrl,
        null,
      );
    });

    it('stops forwarding when the session goes back to the native context', async () => {
      const driver = await createProxiedDriver();
      await driver.setContext('NATIVE_APP');
      assert.equal(driver.bidiProxyUrl, null);
      assert.equal(driver.bidiProxyChannelKey, null);
    });

    it('forwards only to a BiDi socket on this machine', async () => {
      const driver = await createDriver(forward);
      const read = (url: unknown) => (driver.webviews as any).readBiDiUrl({webSocketUrl: url});
      assert.equal(read('ws://127.0.0.1:9515/session/abc'), 'ws://127.0.0.1:9515/session/abc');
      assert.equal(read('ws://localhost:9515/session/abc'), 'ws://localhost:9515/session/abc');
      assert.equal(read('ws://[::1]:9515/session/abc'), 'ws://[::1]:9515/session/abc');
      for (const url of [
        'ws://evil.example:9515/s',
        'wss://127.0.0.1:9515/s',
        'http://127.0.0.1/s',
        'nope',
        '',
        7,
        undefined,
      ]) {
        assert.equal(read(url), null, String(url));
      }
    });

    it('stops forwarding when the application exits', async () => {
      const driver = await createProxiedDriver();
      driver.isAppRunning = () => false;
      Object.assign(driver, {appInfo: {pid: 1}});
      assert.equal(driver.bidiProxyUrl, null);
    });
  });

  describe('getChromedriverOpts', () => {
    const host = (opts: Record<string, unknown>, features: string[] = []) =>
      ({
        opts,
        basePath: '',
        log,
        implicitWaitMs: 0,
        pageLoadTimeoutMs: 0,
        scriptTimeoutMs: 0,
        isFeatureEnabled: (name: string) => features.includes(name),
      }) as any;

    it('enables the download and an unknown build only by their features', () => {
      const none = getChromedriverOpts(host({}), 'Chrome/150.0.0.1', '9515');
      assert.equal(none.isAutodownloadEnabled, false);
      assert.equal(none.allowUnverifiedExecutable, false);
      const download = getChromedriverOpts(host({}, ['chromedriver_autodownload']), null, '9515');
      assert.equal(download.isAutodownloadEnabled, true);
      assert.equal(download.allowUnverifiedExecutable, false);
      const any = getChromedriverOpts(host({}, ['chromedriver_allow_any_executable']), null, '9515');
      assert.equal(any.isAutodownloadEnabled, false);
      assert.equal(any.allowUnverifiedExecutable, true);
    });

    it('uses the capabilities and the port that it is given', () => {
      const opts = getChromedriverOpts(
        host({chromedriverExecutable: '/bin/cd', chromedriverExecutableDir: '/cds'}),
        'Chrome/150.0.0.1',
        '9601',
      );
      assert.equal(opts.executable, '/bin/cd');
      assert.equal(opts.executableDir, '/cds');
      assert.equal(opts.port, '9601');
      assert.deepEqual(opts.details, {info: {Browser: 'Chrome/150.0.0.1'}});
    });

    it('falls back to the default dir when no capabilities are provided', () => {
      const opts = getChromedriverOpts(host({}), null, '9515');
      assert.equal(opts.executable, undefined);
      assert.match(String(opts.executableDir), /chromedriver$/);
    });
  });

  describe('timeouts', () => {
    it('keeps the timeouts in the driver and gives them all to Chromedriver', async () => {
      const driver = await createDriver();
      const calls: unknown[][] = [];
      select(driver, createFakeChromedriver(calls));
      await driver.timeouts(undefined, undefined, 3000, 4000, 5000);
      assert.equal(driver.implicitWaitMs, 5000);
      assert.deepEqual(calls, [['/timeouts', 'POST', {script: 3000, pageLoad: 4000, implicit: 5000}]]);
    });

    it('gives Chromedriver the timeouts of the legacy form as well', async () => {
      const driver = await createDriver();
      const calls: unknown[][] = [];
      select(driver, createFakeChromedriver(calls));
      await driver.timeouts('implicit', 5000);
      assert.equal((calls[0][2] as any).implicit, 5000);
    });

    it('does not fail when Chromedriver does not take the timeouts', async () => {
      const driver = await createDriver();
      select(driver, {
        jwproxy: {
          command: async () => {
            throw new Error('boom');
          },
        },
      });
      await driver.timeouts(undefined, undefined, 3000, 4000, 5000);
      assert.equal(driver.implicitWaitMs, 5000);
    });

    it('answers both timeout routes itself', async () => {
      const routes = (await createDriver()).getProxyAvoidList().map(([method, re]) => `${method} ${String(re)}`);
      assert.ok(routes.some((r) => r.startsWith('POST') && r.includes('timeouts')));
      assert.ok(routes.some((r) => r.startsWith('GET') && r.includes('timeouts')));
    });
  });

  describe('routing', () => {
    it('proxies only in a web view', async () => {
      const driver = await createDriver();
      assert.equal(driver.proxyActive(), false);
      select(driver, createFakeChromedriver());
      assert.equal(driver.proxyActive(), true);
    });

    it('keeps the context and the execute routes of the driver, but not the asynchronous script', async () => {
      const routes = (await createDriver()).getProxyAvoidList().map(([method, re]) => [method, String(re)]);
      const handled = (method: string, url: string) =>
        routes.some(([m, re]) => m === method && new RegExp(re.slice(1, -1)).test(url));
      assert.ok(handled('POST', '/session/s/execute/sync'));
      assert.ok(handled('POST', '/session/s/execute'));
      assert.ok(handled('POST', '/session/s/context'));
      assert.ok(!handled('POST', '/session/s/execute/async'));
      assert.ok(!handled('POST', '/session/s/elements'));
    });

    it('goes back to the native context when the application under test has exited', async () => {
      const driver = await createDriver();
      let running = true;
      driver.isAppRunning = () => running;
      driver.setApplication({ref: {bus: ':1', path: '/a'}, name: 'a', pid: 1} as any);
      select(driver, createFakeChromedriver());
      assert.equal(driver.proxyActive(), true);
      running = false;
      assert.equal(await driver.getCurrentContext(), 'NATIVE_APP');
      assert.equal(driver.proxyActive(), false);
      assert.deepEqual(await driver.getContexts(), ['NATIVE_APP']);
    });

    it('refuses to proxy without a web view', async () => {
      await assert.rejects(async () => await (await createDriver()).proxyCommand('/url', 'GET'), /no web view/);
    });

    it('executes linux: scripts natively and other scripts in the page', async () => {
      const driver = await createDriver();
      const native: unknown[][] = [];
      const web: unknown[][] = [];
      driver.executeMethod = (async (...args: unknown[]) => {
        native.push(args);
      }) as any;
      select(driver, createFakeChromedriver(web));
      await execute.call(driver, 'linux: getClipboard', [{x: 1}]);
      await execute.call(driver, '  linux:getClipboard', [{x: 2}]);
      await execute.call(driver, 'return 1', []);
      assert.deepEqual(native, [
        ['linux: getClipboard', [{x: 1}]],
        ['linux: getClipboard', [{x: 2}]],
      ]);
      assert.deepEqual(web, [['/execute/sync', 'POST', {script: 'return 1', args: []}]]);
    });

    it('stops Chromedriver on session teardown', async () => {
      const driver = await createDriver();
      let stopped = false;
      select(
        driver,
        createFakeChromedriver([], async () => {
          stopped = true;
        }),
      );
      await driver.deleteSession();
      assert.ok(stopped);
      assert.equal(driver.proxyActive(), false);
    });

    it('waits for the Chromedriver of the previous app to stop when the session ends', async () => {
      const driver = await createDriver();
      let stopped = false;
      select(
        driver,
        createFakeChromedriver([], async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          stopped = true;
        }),
      );
      driver.setApplication({ref: {bus: ':1', path: '/a'}, name: 'a', pid: 1} as any);
      assert.equal(driver.proxyActive(), false);
      assert.equal(await driver.getCurrentContext(), 'NATIVE_APP');
      await driver.deleteSession();
      assert.ok(stopped);
    });
  });

  describe('launching an app', () => {
    it('gives every app that the driver starts the debugging port of the session', async () => {
      const driver = await createDriver(undefined, 9333);
      let request: any;
      driver.requireApps = (() => ({
        open: async (r: unknown) => {
          request = r;
          return {info: {ref: {bus: ':1', path: '/a'}, name: 'a', pid: 1}, launched: true};
        },
      })) as any;
      driver.requireSession = (() => ({listWindows: async () => []})) as any;
      await linuxLaunchApp.call(driver, '/bin/app', undefined, ['-a']);
      assert.deepEqual(request.arguments, ['-a', '--remote-debugging-port=9333']);
      await linuxLaunchApp.call(driver, undefined, 5);
      assert.equal(request.arguments, undefined, 'a process that runs already gets no flag');
    });
  });
});
