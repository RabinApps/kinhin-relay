/**
 * A test double that has only the members a test gives it, such as a binding's one method. The
 * code under test calls those members and reads nothing else. Their names are checked against
 * `T`; their types are the test's to get right.
 */
export function stub<T>(members: { [K in keyof T]?: unknown }): T {
  // SAFETY: the test gives every member the code under test reaches; the rest are never read.
  return members as T;
}
