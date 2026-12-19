import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {after, describe, it} from 'node:test';

import {linuxLaunchApp} from '../../lib/commands/applications.js';
import {
  getChromedriverOpts,
  getContexts,
  getSessionTimeouts,
  setContext,
  switchToPage,
} from '../../lib/commands/context.js';
import {execute} from '../../lib/commands/execute.js';
import {findElOrEls} from '../../lib/commands/find.js';
import {pickWebviewPort, withDebuggingPort} from '../../lib/commands/webview-launch.js';
import {LinuxDriver} from '../../lib/driver.js';

const log = {warn: () => {}} as any;

const servers: ReturnType<typeof createServer>[] = [];

/** A debugging endpoint of an app; returns its port */
async function serveCdp(pages: unknown[], browser = 'Chrome/150.0.0.1'): Promise<number> {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/json/version' ? {Browser: browser} : pages));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function makeDriver(opts: Record<string, unknown> = {webviewEnabled: true}) {
  const driver = new LinuxDriver({} as any);
  driver.opts = opts as any;
  return driver;
}

function fakeChromedriver(calls: unknown[][] = [], stop: () => Promise<void> = async () => {}) {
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

    it('picks a free port when none is given', async () => {
      assert.ok(await pickWebviewPort({webviewEnabled: true}, false));
    });

    it('requires the port for an app that may already run', async () => {
      await assert.rejects(pickWebviewPort({webviewEnabled: true}, true), /webviewDevtoolsPort/);
      assert.equal(await pickWebviewPort({webviewEnabled: true, webviewDevtoolsPort: 9555}, true), 9555);
    });

    it('rejects a port out of range', async () => {
      await assert.rejects(pickWebviewPort({webviewEnabled: true, webviewDevtoolsPort: 70000}, false), /port number/);
    });
  });

  describe('withDebuggingPort', () => {
    it('appends the flag and keeps the other arguments', () => {
      const args = ['-a'];
      assert.deepEqual(withDebuggingPort(args, 9333, log), ['-a', '--remote-debugging-port=9333']);
      assert.deepEqual(args, ['-a'], 'must not mutate the arguments');
      assert.deepEqual(withDebuggingPort(undefined, 9333, log), ['--remote-debugging-port=9333']);
    });

    it('replaces the flag of the user in both forms', () => {
      const args = ['--remote-debugging-port', '9444', '-a', '--remote-debugging-port=1', '--remote-debugging-port'];
      assert.deepEqual(withDebuggingPort(args, 9555, log), ['-a', '--remote-debugging-port=9555']);
    });
  });

  describe('getContexts', () => {
    it('returns only NATIVE_APP when web views are disabled', async () => {
      assert.deepEqual(await getContexts.call(makeDriver({})), ['NATIVE_APP']);
    });

    it('lists the pages as WEBVIEW_<id>', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = await serveCdp([
        {id: 'A', type: 'page'},
        {id: 'W', type: 'service_worker'},
      ]);
      assert.deepEqual(await getContexts.call(driver), ['NATIVE_APP', 'WEBVIEW_A']);
    });

    it('lists only NATIVE_APP when the app has no debugging endpoint', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = 1; // nothing listens on it
      driver.log.debug = () => {};
      assert.deepEqual(await getContexts.call(driver), ['NATIVE_APP']);
    });
  });

  describe('setContext', () => {
    it('rejects an unknown web view', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = await serveCdp([]);
      await assert.rejects(setContext.call(driver, 'WEBVIEW_X'), /Web view not found/);
    });

    it('rejects Microsoft Edge web views', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = await serveCdp(
        [{id: 'A', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/page/A'}],
        'Edg/150.0.0.1',
      );
      await assert.rejects(setContext.call(driver, 'WEBVIEW_A'), /Edge/);
    });

    it('lists the details of each web view', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = await serveCdp([{id: 'A', type: 'page', title: 'T'}]);
      assert.deepEqual(await driver.linuxGetContexts(), [
        {id: 'NATIVE_APP'},
        {id: 'WEBVIEW_A', type: 'page', title: 'T'},
      ]);
    });

    it('requires webviewEnabled', async () => {
      await assert.rejects(setContext.call(makeDriver({}), 'WEBVIEW_X'), /webviewEnabled/);
    });

    it('stops Chromedriver and goes back to AT-SPI on NATIVE_APP', async () => {
      const driver = makeDriver();
      let stopped = 0;
      driver.chromedriver = fakeChromedriver([], async () => {
        stopped++;
      });
      driver.currentContext = 'WEBVIEW_A';
      await setContext.call(driver, 'NATIVE_APP');
      assert.equal(stopped, 1);
      assert.equal(driver.chromedriver, null);
      assert.equal(driver.proxyActive(), false);
      assert.equal(await driver.getCurrentContext(), 'NATIVE_APP');
    });
  });

  describe('getChromedriverOpts', () => {
    const details = {port: 1, pages: [], info: {Browser: 'Chrome/150.0.0.1'}};

    it('does not download Chromedriver unless the feature is enabled', () => {
      const driver = makeDriver();
      driver.isFeatureEnabled = () => false;
      assert.equal(getChromedriverOpts.call(driver, details).isAutodownloadEnabled, false);
      driver.isFeatureEnabled = (name: string) => name === 'chromedriver_autodownload';
      assert.equal(getChromedriverOpts.call(driver, details).isAutodownloadEnabled, true);
    });

    it('runs an unknown Chromedriver build only if the feature is enabled', () => {
      const driver = makeDriver();
      driver.isFeatureEnabled = () => false;
      assert.equal(getChromedriverOpts.call(driver, details).allowUnverifiedExecutable, false);
      driver.isFeatureEnabled = (name: string) => name === 'chromedriver_allow_any_executable';
      const opts = getChromedriverOpts.call(driver, details);
      assert.equal(opts.allowUnverifiedExecutable, true);
      assert.equal(opts.isAutodownloadEnabled, false);
    });

    it('uses the capabilities when provided', () => {
      const driver = makeDriver({
        webviewEnabled: true,
        chromedriverExecutable: '/bin/cd',
        chromedriverExecutableDir: '/cds',
      });
      const opts = getChromedriverOpts.call(driver, details);
      assert.equal(opts.executable, '/bin/cd');
      assert.equal(opts.executableDir, '/cds');
    });

    it('falls back to the default dir when no capabilities are provided', () => {
      const opts = getChromedriverOpts.call(makeDriver(), details);
      assert.equal(opts.executable, undefined);
      assert.match(String(opts.executableDir), /chromedriver$/);
    });
  });

  describe('switchToPage', () => {
    it('selects the requested page among several', async () => {
      const calls: unknown[][] = [];
      const cd = {
        jwproxy: {
          command: async (...args: unknown[]) => {
            calls.push(args);
            return args[0] === '/window/handles' ? ['CDwindow-A', 'CDwindow-B'] : null;
          },
        },
      } as any;
      await switchToPage(cd, 'B');
      assert.deepEqual(calls[1], ['/window', 'POST', {handle: 'CDwindow-B'}]);
    });

    it('fails if Chromedriver does not see the page', async () => {
      const cd = {jwproxy: {command: async () => ['A']}} as any;
      await assert.rejects(switchToPage(cd, 'B'), /does not see the web view/);
    });
  });

  describe('timeouts', () => {
    it('keeps the timeouts in the driver and mirrors them to Chromedriver', async () => {
      const driver = makeDriver();
      const calls: unknown[][] = [];
      driver.chromedriver = fakeChromedriver(calls);
      await driver.timeouts(undefined, undefined, 3000, 4000, 5000);
      assert.equal(driver.implicitWaitMs, 5000);
      assert.deepEqual(calls, [
        ['/timeouts', 'POST', {script: 3000}],
        ['/timeouts', 'POST', {pageLoad: 4000}],
        ['/timeouts', 'POST', {implicit: 5000}],
      ]);
    });

    it('keeps explicit null timeouts for the next Chromedriver', async () => {
      const driver = makeDriver();
      await driver.timeouts(undefined, undefined, null, 4000, 5000);
      assert.deepEqual(getSessionTimeouts.call(driver), {implicit: 5000, pageLoad: 4000, script: null});
    });

    it('mirrors legacy timeouts to Chromedriver', async () => {
      const driver = makeDriver();
      const calls: unknown[][] = [];
      driver.chromedriver = fakeChromedriver(calls);
      await driver.timeouts('implicit', 5000);
      assert.deepEqual(calls, [['/timeouts', 'POST', {implicit: 5000}]]);
    });
  });

  describe('routing', () => {
    it('proxies only in a web view', () => {
      const driver = makeDriver();
      assert.equal(driver.proxyActive(), false);
      driver.chromedriver = fakeChromedriver();
      assert.equal(driver.proxyActive(), true);
    });

    it('keeps the context, execute and timeout writes in the driver', () => {
      const routes = makeDriver()
        .getProxyAvoidList()
        .map(([method, re]) => `${method} ${String(re)}`);
      assert.ok(routes.some((r) => r.startsWith('POST') && r.includes('timeouts')));
      assert.ok(routes.some((r) => r.includes('context')));
      assert.ok(!routes.some((r) => r.includes('element')));
    });

    it('executes linux: scripts natively and other scripts in the page', async () => {
      const driver = makeDriver();
      const native: unknown[][] = [];
      const web: unknown[][] = [];
      driver.executeMethod = (async (...args: unknown[]) => {
        native.push(args);
      }) as any;
      driver.chromedriver = fakeChromedriver(web);
      await execute.call(driver, 'linux: getClipboard', [{x: 1}]);
      await execute.call(driver, '  linux:getClipboard', [{x: 2}]);
      await execute.call(driver, 'return 1', []);
      assert.deepEqual(native, [
        ['linux: getClipboard', [{x: 1}]],
        ['linux: getClipboard', [{x: 2}]],
      ]);
      assert.deepEqual(web, [['/execute/sync', 'POST', {script: 'return 1', args: []}]]);
    });

    it('finds elements through Chromedriver in a web view', async () => {
      const driver = makeDriver();
      const calls: unknown[][] = [];
      driver.chromedriver = fakeChromedriver(calls);
      await findElOrEls.call(driver, 'css selector', '#b', true);
      await findElOrEls.call(driver, 'css selector', '#c', false, 'e1');
      assert.deepEqual(calls, [
        ['/elements', 'POST', {using: 'css selector', value: '#b'}],
        ['/element/e1/element', 'POST', {using: 'css selector', value: '#c'}],
      ]);
    });

    it('stops Chromedriver on session teardown', async () => {
      const driver = makeDriver();
      let stopped = false;
      driver.chromedriver = fakeChromedriver([], async () => {
        stopped = true;
      });
      await driver.deleteSession();
      assert.ok(stopped);
      assert.equal(driver.chromedriver, null);
    });

    it('leaves the web view when the application under test changes', async () => {
      const driver = makeDriver();
      let stopped = false;
      driver.chromedriver = fakeChromedriver([], async () => {
        stopped = true;
      });
      driver.currentContext = 'WEBVIEW_A';
      driver.setApplication({ref: {bus: ':1', path: '/a'}, name: 'a', pid: 1} as any);
      assert.equal(driver.chromedriver, null);
      assert.equal(driver.currentContext, null);
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(stopped);
    });
  });

  describe('linux: launchApp', () => {
    it('gives the app the debugging port of the session', async () => {
      const driver = makeDriver();
      driver.webviewDevtoolsPort = 9333;
      let request: any;
      driver.openApplication = (async (r: unknown) => {
        request = r;
        return {info: {ref: {bus: ':1', path: '/a'}, name: 'a', pid: 1}, launched: true};
      }) as any;
      driver.requireSession = (() => ({listWindows: async () => []})) as any;
      await linuxLaunchApp.call(driver, '/bin/app', undefined, ['-a']);
      assert.deepEqual(request.arguments, ['-a', '--remote-debugging-port=9333']);
    });
  });
});
