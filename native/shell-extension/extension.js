import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const BUS_NAME = 'io.appium.LinuxDriver.Windows';
const OBJECT_PATH = '/io/appium/LinuxDriver/Windows';
const INTERFACE = `
<node>
  <interface name="io.appium.LinuxDriver.Windows">
    <method name="List"><arg type="s" direction="out" name="windows"/></method>
    <method name="Update"><arg type="s" direction="in" name="change"/><arg type="s" direction="out" name="window"/></method>
  </interface>
</node>`;

const POPUP_TYPES = new Set([
  Meta.WindowType.MENU,
  Meta.WindowType.DROPDOWN_MENU,
  Meta.WindowType.POPUP_MENU,
  Meta.WindowType.TOOLTIP,
  Meta.WindowType.NOTIFICATION,
  Meta.WindowType.COMBO,
  Meta.WindowType.DND,
  Meta.WindowType.OVERRIDE_OTHER,
]);

/** The shell may take the focus back while a window is still coming up, so it is asked for a few times */
function focusWhenReady(window, attempt = 0) {
  if (POPUP_TYPES.has(window.get_window_type()) || window.has_focus() || attempt >= 10) {
    return;
  }
  Main.activateWindow(window);
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
    focusWhenReady(window, attempt + 1);
    return GLib.SOURCE_REMOVE;
  });
}

const toRect = (r) => ({x: r.x, y: r.y, width: r.width, height: r.height});

function describe(w) {
  const frame = w.get_frame_rect();
  return {
    id: String(w.get_id()),
    pid: w.get_pid(),
    title: w.get_title() ?? '',
    resourceClass: w.get_wm_class() ?? '',
    desktopFile: Shell.WindowTracker.get_default().get_window_app(w)?.get_id() ?? '',
    frame: toRect(frame),
    // The content of a client-drawn window starts at its frame, which is where AT-SPI coordinates start
    client: toRect(w.get_client_content_rect()),
    popup: POPUP_TYPES.has(w.get_window_type()),
    minimized: w.minimized,
    fullscreen: w.is_fullscreen(),
    maximized: w.is_maximized(),
  };
}

export default class WindowsExtension extends Extension {
  enable() {
    this._dbus = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this);
    this._dbus.export(Gio.DBus.session, OBJECT_PATH);
    this._owner = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME, Gio.BusNameOwnerFlags.NONE, null, null);
    // In a session that nobody sits at, the shell's focus-stealing prevention would leave every new window unfocused
    if (GLib.getenv('APPIUM_LINUX_FOCUS_NEW_WINDOWS')) {
      this._mapped = global.window_manager.connect('map', (_wm, actor) => focusWhenReady(actor.meta_window));
    }
  }

  disable() {
    if (this._mapped) {
      global.window_manager.disconnect(this._mapped);
      this._mapped = null;
    }
    Gio.bus_unown_name(this._owner);
    this._dbus.unexport();
    this._dbus = null;
  }

  List() {
    return JSON.stringify(global.display.list_all_windows().map(describe));
  }

  Update(json) {
    const change = JSON.parse(json);
    const window = global.display.list_all_windows().find((w) => String(w.get_id()) === change.id);
    if (!window) {
      return JSON.stringify({gone: true});
    }
    // Leave the states that the change drops first, then take the ones it asks for; the same order as the KWin script
    if (change.minimized === false) window.unminimize();
    if (change.fullscreen === false) window.unmake_fullscreen();
    if (change.maximized === false) window.unmaximize();
    if (change.maximized === true) window.maximize();
    if (change.fullscreen === true) window.make_fullscreen();
    const keep = window.get_frame_rect();
    const {x, y, width, height} = change;
    if (x != null || y != null || width != null || height != null) {
      window.move_resize_frame(false, x ?? keep.x, y ?? keep.y, width ?? keep.width, height ?? keep.height);
    }
    if (change.minimized === true) window.minimize();
    return JSON.stringify({window: describe(window)});
  }
}
