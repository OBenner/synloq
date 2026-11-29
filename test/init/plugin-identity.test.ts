import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  KimiWorkConversationSummary,
  KimiWorkCreateInput,
  KimiWorkListOptions,
} from "../../src/host/kimi-work/control-client.js";
import { pluginNameForProject } from "../../src/init/plugin-renderer.js";
import { initializeTeam, type KimiWorkInitHost } from "../../src/init/initialize-team.js";

// Issue #193: project-scoped plugin identity + installed-name collision guard.

class FakeHost implements KimiWorkInitHost {
  readonly conversations: KimiWorkConversationSummary[] = [];

  async create(input: KimiWorkCreateInput): Promise<KimiWorkConversationSummary> {
    const sequence = this.conversations.length + 1;
    const conversation: KimiWorkConversationSummary = {
      agentId: input.agentId,
      sessionKey: input.sessionKey,
      conversationKey: `created-${sequence}`,
      conversationId: `conversation-${sequence}`,
      origin: input.origin,
      workspacePath: input.workspacePath,
      clientInstructions: input.clientInstructions,
      title: `Chat ${sequence}`,
    };
    this.conversations.push(conversation);
    return conversation;
  }

  async list(options: KimiWorkListOptions): Promise<{
    conversations: KimiWorkConversationSummary[];
    page: { limit: number; hasMore: boolean };
  }> {
    return {
      conversations: this.conversations.filter(
        (conversation) =>
          conversation.agentId === options.agentId &&
          conversation.sessionKey === options.sessionKey &&
          conversation.origin === options.origin &&
          conversation.workspacePath === options.workspacePath,
      ),
      page: { limit: options.limit ?? 100, hasMore: false },
    };
  }
}

describe("pluginNameForProject (#193)", () => {
  it("keeps the plain name only for the synloq project itself", () => {
    expect(pluginNameForProject("synloq")).toBe("synloq");
  });

  it("scopes every other project by slug", () => {
    expect(pluginNameForProject("verdicta")).toBe("synloq-verdicta");
    expect(pluginNameForProject("My App")).toBe("synloq-my-app");
    expect(pluginNameForProject("Team_One")).toBe("synloq-team-one");
  });
});

describe("renderKimiWorkPlugin identity (#193)", () => {
  it("renders the project-scoped plugin name and display name", async () => {
    const root = await mkdtemp(join(tmpdir(), "synloq-193-project-"));
    const home = await mkdtemp(join(tmpdir(), "synloq-193-home-"));
    const pluginSourcePath = join(home, "generated-plugin");

    await initializeTeam({
      projectRoot: root,
      project: "verdicta",
      roles: [{ agentId: "product", title: "Product", role: "Own scope" }],
      pluginSourcePath,
      host: new FakeHost(),
      synloqHome: home,
      runtimeEntrypoint: join(root, "dist", "mcp", "stdio.js"),
      pluginsRegistryPath: join(home, "no-such-registry.json"),
    });

    const manifest = JSON.parse(
      await readFile(join(pluginSourcePath, "kimi.plugin.json"), "utf8"),
    ) as { name: string; interface: { displayName: string } };
    expect(manifest.name).toBe("synloq-verdicta");
    expect(manifest.interface.displayName).toBe("Synloq · verdicta");
  });

  it("refuses to render when the client already has the same plugin name from another source", async () => {
    const root = await mkdtemp(join(tmpdir(), "synloq-193-project-"));
    const home = await mkdtemp(join(tmpdir(), "synloq-193-home-"));
    const pluginSourcePath = join(home, "generated-plugin");
    const registryPath = join(home, "installed.json");
    const otherSource = resolve(join(home, "other-project-plugin"));
    await writeFile(
      registryPath,
      JSON.stringify({
        plugins: [
          {
            id: "synloq-verdicta",
            root: join(home, "installed-copy"),
            originalSource: otherSource,
          },
        ],
      }),
    );

    await expect(
      initializeTeam({
        projectRoot: root,
        project: "verdicta",
        roles: [{ agentId: "product", title: "Product", role: "Own scope" }],
        pluginSourcePath,
        host: new FakeHost(),
        synloqHome: home,
        runtimeEntrypoint: join(root, "dist", "mcp", "stdio.js"),
        pluginsRegistryPath: registryPath,
      }),
    ).rejects.toThrow(/already has plugin "synloq-verdicta" installed from another source/);
  });

  it("accepts the same plugin name when it points at this project's own source", async () => {
    const root = await mkdtemp(join(tmpdir(), "synloq-193-project-"));
    const home = await mkdtemp(join(tmpdir(), "synloq-193-home-"));
    const pluginSourcePath = join(home, "generated-plugin");
    const registryPath = join(home, "installed.json");
    await writeFile(
      registryPath,
      JSON.stringify({
        plugins: [
          {
            id: "synloq-verdicta",
            root: join(home, "installed-copy"),
            originalSource: resolve(pluginSourcePath),
          },
        ],
      }),
    );

    const result = await initializeTeam({
      projectRoot: root,
      project: "verdicta",
      roles: [{ agentId: "product", title: "Product", role: "Own scope" }],
      pluginSourcePath,
      host: new FakeHost(),
      synloqHome: home,
      runtimeEntrypoint: join(root, "dist", "mcp", "stdio.js"),
      pluginsRegistryPath: registryPath,
    });
    expect(result.project).toBe("verdicta");
  });
});
