import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot', 'screenshot_finish');
Gio._promisify(Shell.Screenshot.prototype, 'screenshot_area', 'screenshot_area_finish');

export default class WindowsExtension extends Extension {
  enable() {
    this._sources = new Set();
    this._reads = new Set();
    this._dbus = Gio.DBusExportedObject.wrapJSObject(INTERFACE, this);
    this._dbus.export(Gio.DBus.session, OBJECT_PATH);
    this._owner = Gio.bus_own_name_on_connection(
      Gio.DBus.session,
      BUS_NAME,
      Gio.BusNameOwnerFlags.NONE,
      null,
      () => console.error(`${BUS_NAME} is taken by another program, so the windows cannot be served`),
    );
    // In a session that nobody sits at, the shell's focus-stealing prevention would leave every new window unfocused
    if (GLib.getenv('APPIUM_LINUX_FOCUS_NEW_WINDOWS')) {
      this._mapped = global.window_manager.connect('map', (_wm, actor) => this._focusWhenReady(actor.meta_window));
    }
  }

  disable() {
    if (this._mapped) {
      global.window_manager.disconnect(this._mapped);
      this._mapped = null;
    }
    for (const source of this._sources ?? []) {
      GLib.source_remove(source);
    }
    this._sources = null;
    for (const read of this._reads ?? []) {
      read.cancel();
    }
    this._reads = null;
    if (this._owner) {
      Gio.bus_unown_name(this._owner);
      this._owner = null;
    }
    if (this._dbus) {
      this._dbus.unexport();
      this._dbus = null;
    }
  }

  List() {
    return JSON.stringify(global.display.list_all_windows().map(describe));
  }

  /** @returns The window as JSON, or `null` if there is none with the id */
  Get(id) {
    const window = findWindow(id);
    return JSON.stringify(window ? describe(window) : null);
  }

  Update(json) {
    const change = JSON.parse(json);
    const window = findWindow(change.id);
    if (!window) {
      return JSON.stringify({gone: true});
    }
    const wasNormal = !window.is_maximized() && !window.is_fullscreen();
    // The frame that the window has in no special state is what a later restore goes back to
    if (wasNormal && (change.maximized === true || change.fullscreen === true)) {
      normalFrames.set(window, toRect(window.get_frame_rect()));
    }
    // Leave the states that the change drops first, then take the ones it asks for; the same order as the KWin script
    if (change.minimized === false || change.activate === true) window.unminimize();
    // GNOME Shell 51 leaves a window that is not maximized at the maximized rect if it is unmaximized right after the full screen
    if (change.fullscreen === false && window.is_fullscreen()) window.unmake_fullscreen();
    if (change.maximized === false && window.is_maximized()) window.unmaximize();
    if (change.maximized === true) window.maximize();
    if (change.fullscreen === true) window.make_fullscreen();
    const keep = window.get_frame_rect();
    const {x, y, width, height} = change;
    const moves = x != null || y != null || width != null || height != null;
    if (moves) {
      window.move_resize_frame(false, x ?? keep.x, y ?? keep.y, width ?? keep.width, height ?? keep.height);
    } else if (!wasNormal && !window.is_maximized() && !window.is_fullscreen() && normalFrames.has(window)) {
      // GNOME Shell 51 leaves the full screen at the size of the work area, not at the frame that it had before
      const frame = normalFrames.get(window);
      window.move_resize_frame(false, frame.x, frame.y, frame.width, frame.height);
    }
    if (change.activate === true) window.activate(global.get_current_time());
    if (change.minimized === true) window.minimize();
    return JSON.stringify({window: describe(window)});
  }

  /** Asks the window to close, as its close button does; the application may keep it */
  Close(id) {
    const window = findWindow(id);
    if (!window) {
      return JSON.stringify({gone: true});
    }
    window.delete(global.get_current_time());
    return JSON.stringify({});
  }

  /** The screen, or the area of it if `width` is above 0, as PNG bytes; the shell's own service refuses other clients */
  async ScreenshotAsync([x, y, width, height], invocation) {
    await this._answer(invocation, async () => {
      const [screenWidth, screenHeight] = global.display.get_size();
      const whole = width <= 0 || height <= 0;
      if (!whole && (x < 0 || y < 0 || x + width > screenWidth || y + height > screenHeight)) {
        throw new Error(`the area ${width}x${height} at ${x},${y} is not inside the screen of ${screenWidth}x${screenHeight}`);
      }
      return await shoot(whole ? null : {x, y, width, height});
    });
  }

  /** The part of the screen that the frame of the window covers, so what is above the window shows */
  async ScreenshotWindowAsync([id], invocation) {
    await this._answer(invocation, async () => {
      const window = findWindow(id);
      if (!window) {
        throw new NoSuchWindow(`window ${id} no longer exists`);
      }
      const [screenWidth, screenHeight] = global.display.get_size();
      const {x, y, width, height} = window.get_frame_rect();
      const [left, top] = [Math.max(0, x), Math.max(0, y)];
      const area = {x: left, y: top, width: Math.min(screenWidth, x + width) - left, height: Math.min(screenHeight, y + height) - top};
      if (window.minimized || area.width <= 0 || area.height <= 0) {
        throw new Error('the window is not on the screen');
      }
      return await shoot(area);
    });
  }

  /** The text of the clipboard, empty if it holds none; the owner of the clipboard has to hand it over */
  async GetClipboardTextAsync(_params, invocation) {
    await this._answer(invocation, () => this._readClipboardText(), '(s)');
  }

  SetClipboardText(text) {
    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
  }

  /**
   * @returns The text of the clipboard, `''` if it offers no text; rejects if the owner fails to hand it over. At most
   *   one byte more than the limit is read, and a transfer that is too slow is cancelled, which closes its pipe.
   */
  _readClipboardText() {
    const selection = global.display.get_selection();
    const type = Meta.SelectionType.SELECTION_CLIPBOARD;
    const offered = selection.get_mimetypes(type) ?? [];
    const mimetype = TEXT_TYPES.find((t) => offered.includes(t));
    if (!mimetype) {
      return Promise.resolve('');
    }
    return new Promise((resolve, reject) => {
      const stream = Gio.MemoryOutputStream.new_resizable();
      const cancellable = new Gio.Cancellable();
      let timedOut = false;
      const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, OWNER_TIMEOUT_SECONDS, () => {
        timedOut = true;
        this._sources?.delete(timer);
        cancellable.cancel();
        return GLib.SOURCE_REMOVE;
      });
      this._sources.add(timer);
      this._reads.add(cancellable);
      selection.transfer_async(type, mimetype, MAX_TEXT_BYTES + 1, stream, cancellable, (_selection, result) => {
        this._reads?.delete(cancellable);
        if (this._sources?.delete(timer)) {
          GLib.source_remove(timer);
        }
        try {
          selection.transfer_finish(result);
          stream.close(null);
        } catch (e) {
          reject(new Error(timedOut ? 'the program that owns the clipboard did not hand it over in time' : `cannot read the clipboard: ${e.message}`));
          return;
        }
        const bytes = stream.steal_as_bytes().toArray();
        if (bytes.length > MAX_TEXT_BYTES) {
          reject(new Error(`the clipboard holds more than ${MAX_TEXT_BYTES} bytes of text`));
        } else {
          resolve(new TextDecoder().decode(bytes));
        }
      });
    });
  }

  async _answer(invocation, take, format = '(ay)') {
    try {
      invocation.return_value(new GLib.Variant(format, [await take()]));
    } catch (e) {
      const name = e instanceof NoSuchWindow ? 'NoSuchWindow' : 'Failed';
      invocation.return_dbus_error(`io.appium.LinuxDriver.Error.${name}`, String(e?.message ?? e));
    }
  }

  /** The shell may take the focus back while a window is still coming up, so it is asked for a few times */
  _focusWhenReady(window, attempt = 0) {
    const gone = !window.get_compositor_private();
    if (gone || POPUP_TYPES.has(window.get_window_type()) || window.has_focus() || attempt >= 10) {
      return;
    }
    Main.activateWindow(window);
    const source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
      this._sources?.delete(source);
      this._focusWhenReady(window, attempt + 1);
      return GLib.SOURCE_REMOVE;
    });
    this._sources.add(source);
  }
}

const BUS_NAME = 'io.appium.LinuxDriver.Windows';
const OBJECT_PATH = '/io/appium/LinuxDriver/Windows';
const INTERFACE = `
<node>
  <interface name="io.appium.LinuxDriver.Windows">
    <method name="List"><arg type="s" direction="out" name="windows"/></method>
    <method name="Get"><arg type="s" direction="in" name="id"/><arg type="s" direction="out" name="window"/></method>
    <method name="Update"><arg type="s" direction="in" name="change"/><arg type="s" direction="out" name="window"/></method>
    <method name="Close"><arg type="s" direction="in" name="id"/><arg type="s" direction="out" name="result"/></method>
    <method name="ScreenshotWindow">
      <arg type="s" direction="in" name="id"/>
      <arg type="ay" direction="out" name="png"/>
    </method>
    <method name="Screenshot">
      <arg type="i" direction="in" name="x"/><arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/><arg type="i" direction="in" name="height"/>
      <arg type="ay" direction="out" name="png"/>
    </method>
    <method name="GetClipboardText"><arg type="s" direction="out" name="text"/></method>
    <method name="SetClipboardText"><arg type="s" direction="in" name="text"/></method>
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
    active: global.display.focus_window === w,
  };
}

class NoSuchWindow extends Error {}

/** The frame of each window before it was maximized or made full screen */
const normalFrames = new WeakMap();

/** The text types that the clipboard is read as; the driver reads the same on KDE */
const TEXT_TYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'];
const MAX_TEXT_BYTES = 1 << 20;
/** Less than the 10 s that the helper waits for an answer, so that no call stays open in the shell */
const OWNER_TIMEOUT_SECONDS = 8;

/** @returns The screen, or the area of it, as the bytes of a PNG */
async function shoot(area) {
  const stream = Gio.MemoryOutputStream.new_resizable();
  const screenshot = new Shell.Screenshot();
  await (area ? screenshot.screenshot_area(area.x, area.y, area.width, area.height, stream) : screenshot.screenshot(false, stream));
  stream.close(null);
  return stream.steal_as_bytes().toArray();
}

/** @returns The window with the id, or undefined */
const findWindow = (id) => global.display.list_all_windows().find((w) => String(w.get_id()) === id);
