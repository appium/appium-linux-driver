#!/usr/bin/env python3
"""A GTK4 window with a long scrollable list, for the tests of wheel input.

The label `offset_label` shows how far the list has scrolled, in pixels, and `scroller` is the scrolled window.
"""
import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gtk  # noqa: E402

UI = """
<interface>
  <object class="GtkApplicationWindow" id="window">
    <property name="title">Scroll</property>
    <property name="default-width">360</property>
    <property name="default-height">400</property>
    <child>
      <object class="GtkBox">
        <property name="orientation">vertical</property>
        <child>
          <object class="GtkLabel" id="offset_label"><property name="label">offset 0,0</property></object>
        </child>
        <child>
          <object class="GtkScrolledWindow" id="scroller">
            <property name="vexpand">true</property>
            <child>
              <object class="GtkBox" id="content">
                <property name="orientation">vertical</property>
              </object>
            </child>
          </object>
        </child>
      </object>
    </child>
  </object>
</interface>
"""


def on_activate(app):
    builder = Gtk.Builder.new_from_string(UI, -1)
    window = builder.get_object('window')
    content = builder.get_object('content')
    for row in range(300):
        label = Gtk.Label(label=f'Row {row}')
        label.set_size_request(1000, 40)
        content.append(label)
    scroller = builder.get_object('scroller')
    offset_label = builder.get_object('offset_label')

    def show_offset(_adjustment):
        horizontal = int(scroller.get_hadjustment().get_value())
        vertical = int(scroller.get_vadjustment().get_value())
        offset_label.set_label(f'offset {horizontal},{vertical}')

    scroller.get_hadjustment().connect('value-changed', show_offset)
    scroller.get_vadjustment().connect('value-changed', show_offset)
    window.set_application(app)
    window.present()


application = Gtk.Application(application_id='io.appium.LinuxDriver.ScrollFixture')
application.connect('activate', on_activate)
application.run()
