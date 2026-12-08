---
packages:
  "npm:kinhin-relay": minor
---

## Changes

`kinhin-relay connect` now talks to the relay over version 2 of the machine connection, the same one Kinhin uses. Update the CLI on every machine: the relay closes connections from older versions and asks them to update.
