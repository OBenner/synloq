import { createHash } from "node:crypto";
import { cp, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { writeJsonAtomic, writeTextAtomic } from "../config/atomic-file.js";
import { SynloqError } from "../domain/errors.js";
import {
  defaultPluginsRegistryPath,
  samePluginPath,
  type InstalledPluginEntry,
} from "../host/kimi-work/installed-plugin.js";
import { DEFAULT_LANGUAGE, translate, type Language } from "../i18n/index.js";
import { en } from "../i18n/locales/en.js";
import type { ContactCardRole } from "../config/contact-card.js";
import { roleInstructionsKimi } from "./role-prompt.js";
import type { RoleInput, RenderPluginOptions } from "./types.js";

const OWNER_FILE = ".synloq-owner.json";
const TOOLS = [
  "synloq_list",
  "synloq_send",
  "synloq_reply",
  "synloq_inbox",
  "synloq_wait",
  "synloq_ack",
];

const ownerSchema = z
  .object({ version: z.literal(1), project: z.string().min(1), projectRoot: z.string().min(1) })
  .strict();

function defaultTemplatePath(): string {
  return fileURLToPath(new URL("../../plugins/synloq", import.meta.url));
}

// English canonical charter, pinned by tests (#16). Localized variants come
// from the dictionaries; this export stays as the single English source.
export const TEAM_CHARTER_SUMMARY: string = en["role.charter"];

// Kimi Work role instructions — the shared core rules (src/init/role-prompt.ts,
// issue #32 W4) with no host-specific additions: Kimi delivers them as
// clientInstructions, so no delivery mechanics are needed in the text.
export function roleInstructions(
  role: RoleInput,
  language: Language = DEFAULT_LANGUAGE,
  team?: ContactCardRole[],
): string {
  return roleInstructionsKimi(role, language, team);
}

export async function assertPluginOwnership(
  pluginSourcePath: string,
  project: string,
  projectRoot: string,
): Promise<void> {
  const ownerPath = join(pluginSourcePath, OWNER_FILE);
  try {
    const owner = ownerSchema.parse(JSON.parse(await readFile(ownerPath, "utf8")));
    if (owner.project !== project || owner.projectRoot !== projectRoot) {
      throw new SynloqError("INVALID_INPUT", "Synloq plugin source belongs to another project");
    }
    return;
  } catch (error) {
    if (error instanceof SynloqError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new SynloqError("INVALID_INPUT", "Synloq plugin ownership is invalid");
    }
  }

  try {
    await readFile(join(pluginSourcePath, "kimi.plugin.json"), "utf8");
    throw new SynloqError("INVALID_INPUT", "Synloq plugin source has no project ownership record");
  } catch (error) {
    if (error instanceof SynloqError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Issue #193: project-scoped plugin identity. Kimi Work keeps one personal
 * plugin registration per plugin name, so a static "synloq" name makes a
 * second project's Install/Update rebind every role chat of the first
 * project. The project named "synloq" keeps the historical plain name;
 * every other project renders as `synloq-<slug>` so N projects coexist in
 * one client.
 */
export function pluginNameForProject(project: string): string {
  const slug = project
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" || slug === "synloq" ? "synloq" : `synloq-${slug}`;
}

/**
 * Issue #193: refuse to render when this client already has a plugin with
 * the same name installed from a different source (another project). The
 * registry is a local file read; when it is unreadable the guard is skipped
 * (offline-safe, matching doctor's freshness check).
 */
async function assertPluginNameAvailable(
  pluginName: string,
  pluginSourcePath: string,
  registryPath?: string,
): Promise<void> {
  let registryRaw: string;
  try {
    registryRaw = await readFile(registryPath ?? defaultPluginsRegistryPath(), "utf8");
  } catch {
    return;
  }
  let entries: InstalledPluginEntry[];
  try {
    const parsed = JSON.parse(registryRaw) as { plugins?: InstalledPluginEntry[] };
    entries = Array.isArray(parsed.plugins) ? parsed.plugins : [];
  } catch {
    return;
  }
  const conflict = entries.find(
    (entry) =>
      entry.id === pluginName &&
      entry.originalSource !== undefined &&
      isAbsolute(entry.originalSource) &&
      !samePluginPath(entry.originalSource, pluginSourcePath, process.platform),
  );
  if (conflict) {
    throw new SynloqError(
      "INVALID_INPUT",
      `Kimi Work already has plugin "${pluginName}" installed from another source (${conflict.originalSource}). ` +
        `That registration serves a different project; installing from ${pluginSourcePath} would rebind its role chats. ` +
        "Remove the stale registration in the client first, or check that the project name is correct.",
    );
  }
}

export interface RenderPluginResult {
  version: string;
  previousVersion?: string;
}

export async function renderKimiWorkPlugin(
  options: RenderPluginOptions,
): Promise<RenderPluginResult> {
  const projectRoot = resolve(options.projectRoot);
  const language = options.language ?? DEFAULT_LANGUAGE;
  await assertPluginOwnership(options.pluginSourcePath, options.project, projectRoot);
  // Issue #193: scoped identity + collision guard before anything is written.
  const pluginName = pluginNameForProject(options.project);
  await assertPluginNameAvailable(
    pluginName,
    options.pluginSourcePath,
    options.pluginsRegistryPath,
  );
  const manifestPath = join(options.pluginSourcePath, "kimi.plugin.json");
  // Issue #36 (a): capture the previously rendered version so init can tell
  // the operator whether the channel set actually changed.
  let previousVersion: string | undefined;
  try {
    const existing = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: unknown };
    if (typeof existing.version === "string") previousVersion = existing.version;
  } catch {
    // First render (or an unreadable manifest) — no previous version.
  }
  const templatePath = options.templatePath ?? defaultTemplatePath();
  await cp(templatePath, options.pluginSourcePath, {
    recursive: true,
    filter: (source) => {
      const path = relative(templatePath, source);
      return (
        path === "" ||
        (path !== "kimi.plugin.json" && path !== OWNER_FILE && !path.startsWith("agents"))
      );
    },
  });

  const manifest = JSON.parse(
    await readFile(join(templatePath, "kimi.plugin.json"), "utf8"),
  ) as Record<string, unknown> & {
    version: string;
    interface: Record<string, unknown> & { mcpOverrides?: Record<string, unknown> };
  };
  const servers = Object.fromEntries(
    options.roles.map(({ role, configPath }) => [
      `synloq-${role.agentId}`,
      {
        command: "node",
        args: [resolve(options.runtimeEntrypoint), resolve(configPath)],
        enabledTools: TOOLS,
        startupTimeoutMs: 10_000,
        toolTimeoutMs: 35_000,
        enabled: true,
      },
    ]),
  );
  const overrides = Object.fromEntries(
    options.roles.map(({ role }) => [
      `synloq-${role.agentId}`,
      {
        displayName: translate(language, "channel.displayName", { title: role.title }),
        description: translate(language, "channel.description", { agentId: role.agentId }),
      },
    ]),
  );
  const team = options.roles.map(({ role }) => ({ agentId: role.agentId, host: role.host }));
  const agents = options.roles.map(({ role }) => ({
    agentId: role.agentId,
    content: [
      "---",
      `name: synloq-${role.agentId}`,
      `description: ${role.title} — ${role.role}`,
      "---",
      "",
      `# ${role.title}`,
      "",
      roleInstructions(role, language, team),
      "",
    ].join("\n"),
  }));
  const digest = createHash("sha256")
    .update(JSON.stringify({ projectRoot, servers, overrides, agents }))
    .digest("hex")
    .slice(0, 12);
  manifest.version = `0.1.0+local.${options.projectKey}.${digest}`;
  // Issue #193: the rendered plugin carries the project-scoped identity so
  // the client registers it as a distinct personal plugin per project.
  manifest.name = pluginName;
  if (pluginName !== "synloq") {
    manifest.interface.displayName = `Synloq · ${options.project}`;
  }
  manifest.interface.mcpOverrides = overrides;
  manifest.mcpServers = servers;

  await writeJsonAtomic(manifestPath, manifest, 0o644);
  const locale = JSON.parse(
    await readFile(join(templatePath, "locales", "zh-CN.json"), "utf8"),
  ) as { mcpOverrides?: Record<string, unknown> };
  locale.mcpOverrides = overrides;
  await writeJsonAtomic(join(options.pluginSourcePath, "locales", "zh-CN.json"), locale, 0o644);
  await writeJsonAtomic(join(options.pluginSourcePath, OWNER_FILE), {
    version: 1,
    project: options.project,
    projectRoot,
  });
  for (const { agentId, content } of agents) {
    await writeTextAtomic(
      join(options.pluginSourcePath, "agents", `synloq-${agentId}.md`),
      content,
      0o644,
    );
  }
  return { version: manifest.version, ...(previousVersion ? { previousVersion } : {}) };
}
