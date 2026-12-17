"""Regenerates the AT-SPI role and state name tables of lib/atspi/roles.ts and lib/atspi/states.ts.

Run it on a Linux machine that has PyGObject and libatspi. It prints JSON to stdout; see lib/atspi/roles.ts
for how the result is consumed.
"""
import json

import gi

gi.require_version('Atspi', '2.0')
from gi.repository import Atspi  # noqa: E402


def collect_roles() -> dict[int, str]:
    """Maps the role ids to their non-localized names."""
    return {
        int(role): Atspi.role_get_name(role)
        for role in Atspi.Role.__enum_values__.values()
        if not role.value_name.endswith('LAST_DEFINED')
    }


def collect_states() -> dict[int, str]:
    """Maps the state bit indexes to their names."""
    return {
        int(state): state.value_nick
        for state in Atspi.StateType.__enum_values__.values()
        if not state.value_name.endswith('LAST_DEFINED')
    }


def main() -> None:
    print(json.dumps({'roles': collect_roles(), 'states': collect_states()}, sort_keys=True))


if __name__ == '__main__':
    main()
