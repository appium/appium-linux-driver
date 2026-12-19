//! The primary monitor of Mutter, which `org.gnome.Mutter.DisplayConfig` tells over the session bus; Mutter's Wayland
//! interfaces do not.

use std::collections::HashMap;
use std::time::Duration;

use zbus::blocking::connection::Builder as BusBuilder;
use zbus::blocking::Proxy as BusProxy;
use zbus::zvariant::OwnedValue;

/// How long the connector may take to read; the bus setup has no timeout of its own
const TIMEOUT: Duration = Duration::from_secs(3);

type Properties = HashMap<String, OwnedValue>;
/// connector, vendor, product, serial
type MonitorId = (String, String, String, String);
/// id, mode id, width, height, refresh, preferred scale, supported scales, properties
type Mode = (String, i32, i32, f64, f64, Vec<f64>, Properties);
/// x, y, scale, transform, primary, monitors, properties
type LogicalMonitor = (i32, i32, f64, u32, bool, Vec<MonitorId>, Properties);
type State = (
    u32,
    Vec<(MonitorId, Vec<Mode>, Properties)>,
    Vec<LogicalMonitor>,
    Properties,
);

/// The connector of the primary monitor, if Mutter says one within the time
pub fn primary_connector() -> Option<String> {
    let (sender, receiver) = std::sync::mpsc::channel();
    // A thread bounds the bus setup; one that hangs is left behind
    std::thread::spawn(move || {
        let _ = sender.send(read());
    });
    receiver.recv_timeout(TIMEOUT).ok().flatten()
}

fn read() -> Option<String> {
    let bus = BusBuilder::session()
        .ok()?
        .method_timeout(TIMEOUT)
        .build()
        .ok()?;
    let config = BusProxy::new(
        &bus,
        "org.gnome.Mutter.DisplayConfig",
        "/org/gnome/Mutter/DisplayConfig",
        "org.gnome.Mutter.DisplayConfig",
    )
    .ok()?;
    let state: State = config.call("GetCurrentState", &()).ok()?;
    primary_of(&state.2)
}

fn primary_of(logical: &[LogicalMonitor]) -> Option<String> {
    let primary = logical.iter().find(|l| l.4)?;
    primary.5.first().map(|m| m.0.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn logical(primary: bool, connectors: &[&str]) -> LogicalMonitor {
        let ids = connectors
            .iter()
            .map(|c| (c.to_string(), String::new(), String::new(), String::new()))
            .collect();
        (0, 0, 1.0, 0, primary, ids, Properties::new())
    }

    #[test]
    fn picks_the_first_connector_of_the_primary_logical_monitor() {
        let monitors = [
            logical(false, &["DP-1"]),
            logical(true, &["HDMI-1", "HDMI-2"]),
        ];
        assert_eq!(primary_of(&monitors).as_deref(), Some("HDMI-1"));
        assert_eq!(primary_of(&[logical(false, &["DP-1"])]), None);
        assert_eq!(primary_of(&[]), None);
    }
}
