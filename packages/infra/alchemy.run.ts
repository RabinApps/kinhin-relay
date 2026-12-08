import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { kinhinRelay } from "./src/stack.ts";

// `alchemy deploy` and `alchemy dev` run this stack. A deploy keeps its state in the Cloudflare
// account, so a self-host deploy from alchemy.new needs nothing but a Cloudflare login. `alchemy
// dev` runs every resource locally and keeps its state on disk, so it needs no account at all.
const dev = process.env.ALCHEMY_DEV === "true";

export default Alchemy.Stack(
  "KinhinRelay",
  // SAFETY: both state layers satisfy the stack's state; their Layer types don't unify.
  {
    providers: Cloudflare.providers(),
    state: (dev ? Alchemy.localState() : Cloudflare.state()) as ReturnType<typeof Cloudflare.state>,
  },
  kinhinRelay,
);
