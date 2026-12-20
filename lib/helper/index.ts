export {
  HELPER_BINARY,
  HelperClient,
  HelperRequestError,
  STREAMER_BINARY,
  getPrebuiltHelperPath,
  resolveHelperPath,
  resolveStreamerPath,
} from './client.js';
export {HelperManager, createHelperLauncher} from './manager.js';
export type {HelperLauncher, HelperProcess} from './manager.js';
export {containsSpecialKeys, ensureKnownKey} from './keys.js';
export {getScreenArea, selectDisplays} from './display.js';
export type {DisplayInfo} from './display.js';
export type {CompositorWindow, WindowChange} from './windows.js';
export {PROTOCOL_VERSION} from './protocol.js';
export type {HelperInfo} from './protocol.js';
export {STREAMER_PROTOCOL, ScreenStreamer, StreamUnavailableError, createStreamerLauncher} from './streamer.js';
export type {
  ScreenStreamHandle,
  ScreenStreamHandlers,
  ScreenStreamRequest,
  StreamedUnit,
  StreamerLauncher,
  StreamerProcess,
  VideoStreamSupport,
} from './streamer.js';
