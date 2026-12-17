# Generate AT-SPI role/state name tables from the installed libatspi (JSON on stdout)
"""Regenerates lib/atspi/roles.ts and lib/atspi/states.ts data (run inside a Linux box with PyGObject + libatspi).

Prints JSON; see lib/atspi/roles.ts for how it is consumed."""
import gi, json
gi.require_version('Atspi', '2.0')
from gi.repository import Atspi
roles = {}
for r in Atspi.Role.__enum_values__.values():
    if r.value_name.endswith('LAST_DEFINED'): continue
    roles[int(r)] = Atspi.role_get_name(r)
states = {int(s): s.value_nick for s in Atspi.StateType.__enum_values__.values() if not s.value_name.endswith('LAST_DEFINED')}
print(json.dumps({'roles': roles, 'states': states}, sort_keys=True))
