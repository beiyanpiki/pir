import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { findIssues } from "../../dist/core/supervisor.js";
import { createAppContext } from "../../dist/app/context.js";
import { createTempGitRepo } from "../fixtures/helpers.js";

/**
 * Scripted session factory: plays the model by invoking the very tools the
 * real sessions expose, so the loop runs without any model or network. Only
 * the reviewer is scripted; any other session is a test bug and fails loudly.
 */
class FakeSessionFactory {
  constructor({ reviewerScript }) {
    this.reviewerScript = reviewerScript;
  }
  async createSession(config) {
    const factory = this;
    return {
      config,
      async prompt() {
        if (config.systemRole !== "code reviewer") throw new Error(`unexpected session role: ${config.systemRole}`);
        const tool = (name) => {
          const found = config.tools.find((candidate) => candidate.name === name);
          if (!found) throw new Error(`tool not found in fake session: ${name}`);
          return found;
        };
        await factory.reviewerScript(tool);
      },
      getLastAssistantText: () => "fake assistant text",
      getLastAssistantError: () => undefined,
      dispose() {},
    };
  }
}

test("findIssues: a reviewer that only reads the get_change overview covers the hunks the overview inlined", async () => {
  const repo = createTempGitRepo();
  repo.write("src/pay.ts", "export function retry(): void {}\n");
  repo.commit("init");
  repo.write("src/pay.ts", "export function retry(): void { consumeQuota(); }\n");
  repo.commit("introduce bug");
  const ctx = await createAppContext(repo.dir, { noSyncIndex: true, dbPath: path.join(repo.dir, "m.sqlite") });
  const overviews = [];
  const factory = new FakeSessionFactory({
    reviewerScript: async (tool) => {
      // One overview call and nothing else: no path+hunkIndex page, no
      // read_code. The small file is inlined whole, so that single tool
      // result is the only way the hunk's raw lines can have been read.
      overviews.push((await tool("get_change").execute({})).text);
      await tool("finish_round").execute({ summary: "read the overview", nextFocus: [], needsMoreRounds: false });
    },
  });
  try {
    const outcome = await findIssues({
      repoRoot: repo.dir,
      memory: ctx.memory,
      codeMap: ctx.codeMap,
      factory,
      options: {},
    });
    // Precondition: the session's one tool result carried the raw lines.
    assert.equal(overviews.length, 1);
    assert.match(overviews[0], /^\+export function retry\(\): void \{ consumeQuota\(\); \}$/m);
    assert.doesNotMatch(overviews[0], /Hunk bodies omitted/);
    assert.deepEqual(outcome.rounds[0].coverage, { hunksTotal: 1, hunksCovered: 1, filesTotal: 1, filesCovered: 1 });
  } finally {
    ctx.memory.close();
    repo.cleanup();
  }
});
