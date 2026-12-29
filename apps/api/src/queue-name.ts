// Which queue a batch came from. A deploy names its queues after its stage
// (`kinhin-relay-<stage>-<queue>`, packages/infra/src/stack.ts), while the code knows each one by its
// unstaged name (`kinhin-relay-<queue>`).
const PREFIX = "kinhin-relay-";

/** Whether `queue`, as a batch names it, is the one the code calls `name`, on any stage. */
export function isQueue(queue: string, name: string) {
  return (
    queue === name || (queue.startsWith(PREFIX) && queue.endsWith(`-${name.slice(PREFIX.length)}`))
  );
}
