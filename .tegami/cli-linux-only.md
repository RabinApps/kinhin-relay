---
packages:
  "npm:kinhin-relay": minor
---

## Changes

The CLI now runs on Linux only. On a Mac, use Kinhin to take jobs.

You can use `connect`, `login`, `init`, `pause`, `resume` and `whoami`. The `share`, `workspaces`, `firewall`, `cache`, `history`, `jobs`, `benchmark`, `blacksmith` and `feedback` commands are gone, and so are the VM options of `connect` (`--isolated`, `--macos`, `--cpus`, `--memory`, `--image`, `--local-network` and the cache options). To change who can run jobs on a machine, pass `--share` to `connect` or `login`. To change a machine's workspaces, use the Runners page.

The CLI no longer checks npm for a newer version.
