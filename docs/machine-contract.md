# Machine contract

Machine clients, the `kinhin-relay` CLI and the Kinhin Mac app, talk to Relay through a small
contract kept apart from the dashboard API. It covers signing a machine in, what a machine reads
and changes about itself, and the machine socket.

- The contract is Effect Schema in `packages/machine-protocol/src/contract`. It describes routes
  the API already serves, and `apps/api/src/machine-contract.test.ts` fails when a handler's answer
  and the contract differ, or when the contract names a route the API doesn't serve.
- `packages/machine-protocol/machine-contract.json` is the OpenAPI 3.1 document clients vendor and
  generate code from. Run `nub run machine-contract` after changing the contract; a test fails
  while the file is out of date.
- The API serves the same document at `/api/openapi.json`. Its `info.x-clients` gives the oldest
  and newest client versions this Relay supports, by client name, and `info.x-protocols` lists the
  machine socket protocol versions it speaks.

`GET /api/machines/me/settings` answers the machine's settings as a JSON Schema form and their
current values, and `PUT` takes back the values that changed. Relay applies who can run jobs on the
machine and its workspaces; the client applies the rest, such as cache sizes and local network
access, and reads them again on each connect. To add a setting, add it to
`packages/machine-protocol/src/contract/settings.ts`, and clients show it without a release.

Clients must ignore fields they don't know, so add a field as optional rather than changing one.
Every object in the document allows extra properties for that reason.

Both clients sign in with the device flow: `kinhin-relay-cli` and `kinhin` are the accepted
`client_id` values.
