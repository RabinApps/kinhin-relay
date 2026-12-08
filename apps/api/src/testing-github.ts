import { generateKeyPairSync } from "node:crypto";
import { vi } from "vitest";

// A stand-in for the GitHub REST API: tests list the calls it answers, and fetch sends every
// request to https://api.github.com through them. A call no route answers fails the way an
// unstubbed request does, so a test can't depend on GitHub by accident. Undo with
// vi.unstubAllGlobals().

/** One answered call: its method, a pattern for its path (with the query), and the answer. */
export interface GitHubRoute {
  method: string;
  path: RegExp;
  answer: (request: Request, match: RegExpMatchArray) => Response | Promise<Response>;
}

export function fakeGitHub(routes: GitHubRoute[]) {
  const outside = globalThis.fetch;

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin !== "https://api.github.com") return outside(input, init);
    const path = url.pathname + url.search;

    for (const route of routes) {
      const match = request.method === route.method ? path.match(route.path) : null;

      if (match) return route.answer(request, match);
    }

    throw new Error(`The fake GitHub doesn't answer ${request.method} ${path}`);
  });
}

/**
 * The calls that ask whether a user can push to a repo: a user (by account id) has write
 * permission on the repos `pushers` lists them under, and read permission elsewhere.
 */
export function pushPermissions(pushers: Map<string, Set<number>>): GitHubRoute[] {
  return [
    {
      method: "GET",
      path: /^\/user\/(\d+)$/,
      answer: (_request, [, id]) => Response.json({ id: Number(id), login: `user-${id}` }),
    },
    {
      method: "GET",
      path: /^\/repos\/([^/]+\/[^/]+)\/collaborators\/user-(\d+)\/permission$/,
      answer: (_request, [, repo, id]) =>
        Response.json({ permission: pushers.get(repo)?.has(Number(id)) ? "write" : "read" }),
    },
  ];
}

let pem: string | undefined;

/** A private key for the test App, as the Secrets Store hands it out, so it can sign App JWTs. */
export const appPrivateKey = {
  get: async () => {
    pem ??= generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();

    return pem;
  },
};

/** The call that uninstalls the App, recording each installation id it's asked to remove. */
export function uninstalls(removed: number[]): GitHubRoute {
  return {
    method: "DELETE",
    path: /^\/app\/installations\/(\d+)$/,
    answer: (_request, [, id]) => {
      removed.push(Number(id));

      return new Response(null, { status: 204 });
    },
  };
}

/** The call that mints an installation token, answering with `token` for every installation. */
export function mintsTokens(token: string): GitHubRoute {
  return {
    method: "POST",
    path: /^\/app\/installations\/\d+\/access_tokens$/,
    answer: () => Response.json({ token }, { status: 201 }),
  };
}

/** An org's runner group as GitHub describes it, with the repositories a `selected` group lists. */
export interface FakeRunnerGroup {
  id: number;
  name: string;
  visibility: "all" | "private" | "selected";
  restricted_to_workflows?: boolean;
  allows_public_repositories?: boolean;
  repositoryIds?: number[];
}

/** The calls that read an org's runner group and the repositories it lets use its runners. */
export function runnerGroup(group: FakeRunnerGroup): GitHubRoute[] {
  const { repositoryIds = [], ...body } = group;

  return [
    {
      method: "GET",
      path: new RegExp(`^/orgs/[^/]+/actions/runner-groups/${group.id}$`),
      answer: () => Response.json(body),
    },
    {
      method: "GET",
      path: new RegExp(`^/orgs/[^/]+/actions/runner-groups/${group.id}/repositories\\?`),
      answer: () =>
        Response.json({
          total_count: repositoryIds.length,
          repositories: repositoryIds.map((id) => ({ id })),
        }),
    },
  ];
}

/** A self-hosted runner GitHub holds: busy with a job or not, and connected or not. */
export interface FakeRunner {
  busy: boolean;
  status: "online" | "offline";
}

/**
 * GitHub's self-hosted runners, in any org or repo: just-in-time runners made through
 * generate-jitconfig get ids from `nextId` up, and `deleted` lists each runner removed. A test
 * changes a runner by setting it in `runners`.
 */
export class FakeRunners {
  readonly runners = new Map<number, FakeRunner>();
  readonly deleted: number[] = [];
  // Each runner whose status was read, in order.
  readonly reads: number[] = [];
  nextId = 5;

  routes(): GitHubRoute[] {
    const scope = String.raw`^/(?:orgs/[^/]+|repos/[^/]+/[^/]+)/actions/runners`;

    return [
      {
        method: "POST",
        path: new RegExp(`${scope}/generate-jitconfig$`),
        answer: () => {
          const id = this.nextId++;
          this.runners.set(id, { busy: false, status: "offline" });

          return Response.json({ runner: { id }, encoded_jit_config: "jit" }, { status: 201 });
        },
      },
      {
        method: "GET",
        path: new RegExp(`${scope}/(\\d+)$`),
        answer: (_request, [, id]) => {
          this.reads.push(Number(id));
          const runner = this.runners.get(Number(id));

          return runner
            ? Response.json({ id: Number(id), ...runner })
            : Response.json({ message: "Not Found" }, { status: 404 });
        },
      },
      {
        method: "DELETE",
        path: new RegExp(`${scope}/(\\d+)$`),
        answer: (_request, [, id]) => {
          const found = this.runners.delete(Number(id));
          this.deleted.push(Number(id));

          return found
            ? new Response(null, { status: 204 })
            : Response.json({ message: "Not Found" }, { status: 404 });
        },
      },
      {
        method: "GET",
        path: /^\/orgs\/[^/]+\/actions\/runner-groups\?/,
        answer: () => Response.json({ total_count: 0, runner_groups: [] }),
      },
    ];
  }
}
