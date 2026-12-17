---
title: Execute Methods
---

Extension commands are called with `driver.execute_script('linux: <name>', [{...}])`.

## linux: listApplications

Lists the applications registered on the accessibility bus. Useful to see why attaching fails.

Returns an array of `{name, pid, ref: {bus, path}}`.
