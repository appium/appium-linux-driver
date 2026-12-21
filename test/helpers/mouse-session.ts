// A driver with a fake accessibility tree, two compositor windows and a fake helper, for the tests of mouse actions
import type {ActionSequence} from '@appium/types';

import {AtspiSession} from '../../lib/atspi/session.js';
import {LinuxDriver} from '../../lib/driver.js';
import type {CompositorWindow} from '../../lib/helper/windows.js';
import {FakeHelper, createHelperManager} from './fake-helper.js';
import {FakeTransport, ROLE, STATE, createRef} from './fake-transport.js';

export const PID = 4242;
/** The content area of the window on the screen; AT-SPI positions of its elements start here */
export const CLIENT = {x: 100, y: 50, width: 400, height: 300};

export const WINDOW: CompositorWindow = {
  id: '{1}',
  pid: PID,
  title: 'Main',
  resourceClass: 'app',
  desktopFile: 'app',
  frame: {x: 100, y: 30, width: 400, height: 320},
  client: CLIENT,
  popup: false,
  minimized: false,
  fullscreen: false,
  maximized: false,
  active: false,
};

export function createDriver(helper: FakeHelper): LinuxDriver {
  const stateBits = [STATE.showing, STATE.visible];
  const fake = new FakeTransport([
    {path: '/root', role: ROLE.application, children: ['/w', '/w2', '/menu']},
    {path: '/w', role: ROLE.frame, name: 'Main', stateBits, children: ['/button']},
    {path: '/button', role: ROLE.pushButton, name: 'OK'},
    {path: '/w2', role: ROLE.frame, name: 'Second', stateBits, children: ['/panel']},
    {path: '/panel', role: ROLE.panel, children: ['/button2']},
    {path: '/button2', role: ROLE.pushButton, name: 'Other'},
    {path: '/menu', role: ROLE.panel, children: ['/item']},
    {path: '/item', role: ROLE.pushButton, name: 'Item'},
  ]);
  const driver = new LinuxDriver({} as any);
  driver.atspi = new AtspiSession(fake, fake);
  driver.appRef = createRef('/root');
  driver.opts = {} as any;
  (driver as any).appInfo = {ref: createRef('/root'), name: 'app', pid: PID};
  driver.isAppRunning = () => true;
  driver.helper = createHelperManager(helper);
  // The button is 40x20 at (10, 20) of its window
  driver.atspi.getExtents = async () => ({x: 10, y: 20, width: 40, height: 20});
  return driver;
}

export function createHelper(): FakeHelper {
  const helper = new FakeHelper();
  helper.windows = [
    structuredClone(WINDOW),
    {...structuredClone(WINDOW), id: '{2}', title: 'Second', client: {x: 700, y: 400, width: 400, height: 300}},
  ];
  helper.screen = {width: 1280, height: 800};
  return helper;
}

export const buildMouseActions = (...actions: object[]) =>
  [{type: 'pointer', id: 'mouse', actions}] as ActionSequence[];
export const getInputRequests = (helper: FakeHelper) => helper.requests.filter((r) => r.startsWith('input.'));

export const buildWheelActions = (...actions: object[]) => [{type: 'wheel', id: 'wheel', actions}] as ActionSequence[];
