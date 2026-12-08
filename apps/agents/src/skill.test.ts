import { McpServer } from "@modelcontextprotocol/server";
import { expect, test, vi } from "vitest";
import { SKILL_FILES } from "./skills.ts";
import { toolContext } from "./context.ts";
import { registerTools } from "./tools.ts";
import { registerWriteTools } from "./write-tools.ts";

const skill = SKILL_FILES["kinhin-relay-ci-insights/SKILL.md"];

// The kinhin-relay-ci-insights skill (skills/ at the repo root, installed with `npx skills add`)
// tells agents which tool answers which question. Keep its table in step with the server.
test("the ci-insights skill names every MCP tool, and only those", () => {
  const server = new McpServer({ name: "kinhin-relay", version: "0.0.0" });
  const registerTool = vi.spyOn(server, "registerTool");

  const notCalled = async () => {
    throw new Error("not called");
  };

  const context = toolContext(notCalled, []);
  registerTools(server, context);
  registerWriteTools(server, context);
  const registered = registerTool.mock.calls.map(([name]) => name);

  const table = skill.slice(skill.indexOf("## Tools"), skill.indexOf("## Common questions"));
  const named = [...table.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]);

  expect(new Set(named)).toEqual(new Set(registered));
});
