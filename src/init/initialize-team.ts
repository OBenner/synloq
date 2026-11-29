import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { writeJsonAtomic } from "../config/atomic-file.js";
import { CredentialStore } from "../config/credentials.js";
import { loadManifestLanguage, mergeManifestParticipants } from "../config/manifest.js";
import { hostSchema, HOST_CAPABILITIES } from "../config/hosts.js";
import { isLoopbackHttpUrl } from "../transport/loopback.js";
import { projectPaths } from "../config/paths.js";
import {
  TeamStateStore,
  type KimiWorkTeamConversation,
  type TeamState,
} from "../config/team-state.js";
import { SynloqError } from "../domain/errors.js";
import { agentId, requireParticipantAgentId, type Participant } from "../domain/message.js";
import { DEFAULT_LANGUAGE, type Language } from "../i18n/index.js";
import type {
  KimiWorkConversationSummary,
  KimiWorkListResult,
} from "../host/kimi-work/control-client.js";
import { FileSecurityAuditLog, auditLogPath } from "../relay/audit-log.js";
import {
  assertPluginOwnership,
  renderKimiWorkPlugin,
  roleInstructions,
} from "./plugin-renderer.js";
import { DEFAULT_RELAY_URL, roleRuntimeConfig } from "./runtime-config.js";
import type {
  InitializeTeamOptions,
  InitializeTeamResult,
  InitializedRole,
  KimiWorkInitHost,
  RenderPluginRole,
  RoleInput,
} from "./types.js";

const roleSchema = z
  .object({
    agentId,
    host: hostSchema.optional(),
    placement: z.string().min(1).optional(),
    title: z.string().min(1).max(128),
    role: z.string().min(1).max(8_000),
    instructions: z.string().min(1).max(16_000).optional(),
    conversationKey: z.string().min(1).max(256).optional(),
  })
  .strict();

export function parseRoleInputs(
  project: unknown,
  roles: unknown,
): { project: string; roles: RoleInput[] } {
  const parsedProject = z.string().min(1).max(128).parse(project);
  const parsedRoles = z.array(roleSchema).min(1).parse(roles) as RoleInput[];
  for (const role of parsedRoles) requireParticipantAgentId(role.agentId);
  if (
    parsedRoles.some(
      (role) =>
        role.placement !== undefined &&
        !HOST_CAPABILITIES[role.host ?? "kimi-work"].canProvisionConfig,
    )
  ) {
    throw new SynloqError(
      "INVALID_INPUT",
      "placement is only supported by config-provisionable hosts",
    );
  }
  const ids = new Set(parsedRoles.map((role) => role.agentId));
  if (ids.size !== parsedRoles.length) {
    throw new SynloqError("INVALID_INPUT", "Synloq role IDs must be unique");
  }
  const suppliedKeys = parsedRoles.flatMap((role) => role.conversationKey ?? []);
  if (new Set(suppliedKeys).size !== suppliedKeys.length) {
    throw new SynloqError("INVALID_INPUT", "one conversation cannot belong to multiple roles");
  }
  return { project: parsedProject, roles: parsedRoles };
}

async function listClientConversations(
  host: KimiWorkInitHost,
  projectRoot: string,
): Promise<KimiWorkConversationSummary[]> {
  const conversations: KimiWorkConversationSummary[] = [];
  let cursor: string | undefined;
  for (;;) {
    const result: KimiWorkListResult = await host.list({
      agentId: "main",
      sessionKey: "agent:main:main",
      origin: "client",
      workspacePath: projectRoot,
      limit: 100,
      includeTemporary: false,
      ...(cursor ? { cursor } : {}),
    });
    conversations.push(...result.conversations);
    if (!result.page.hasMore) return conversations;
    if (!result.page.nextCursor || result.page.nextCursor === cursor) {
      throw new SynloqError("INVALID_INPUT", "Kimi Work conversation pagination is invalid");
    }
    cursor = result.page.nextCursor;
  }
}

function eligible(conversation: KimiWorkConversationSummary, projectRoot: string): boolean {
  return (
    conversation.agentId === "main" &&
    conversation.sessionKey === "agent:main:main" &&
    conversation.origin === "client" &&
    conversation.workspacePath === projectRoot
  );
}

function binding(
  role: RoleInput,
  conversation: KimiWorkConversationSummary,
  projectRoot: string,
): KimiWorkTeamConversation {
  if (!eligible(conversation, projectRoot)) {
    throw new SynloqError("INVALID_INPUT", "Kimi Work conversation is not eligible for this role");
  }
  return {
    agentId: role.agentId,
    workAgentId: "main",
    sessionKey: "agent:main:main",
    conversationKey: conversation.conversationKey,
    conversationId: conversation.conversationId,
    ...(conversation.kernelSessionId ? { kernelSessionId: conversation.kernelSessionId } : {}),
    workspacePath: projectRoot,
  };
}

function exactConversation(
  conversations: KimiWorkConversationSummary[],
  conversationKey: string,
  projectRoot: string,
): KimiWorkConversationSummary {
  const matches = conversations.filter(
    (conversation) =>
      conversation.conversationKey === conversationKey && eligible(conversation, projectRoot),
  );
  if (matches.length !== 1) {
    throw new SynloqError("INVALID_INPUT", "Kimi Work conversation binding cannot be verified");
  }
  return matches[0]!;
}

export async function resolveLanguage(projectRoot: string, explicit?: Language): Promise<Language> {
  if (explicit !== undefined) return explicit;
  try {
    // Preserve the language of an existing manifest on re-init; a fresh
    // project defaults to English.
    return await loadManifestLanguage(projectRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_LANGUAGE;
    throw error;
  }
}

export async function initializeTeam(
  options: InitializeTeamOptions,
): Promise<InitializeTeamResult> {
  const { project, roles } = parseRoleInputs(options.project, options.roles);
  const relayUrl = options.relayUrl ?? DEFAULT_RELAY_URL;
  if (!isLoopbackHttpUrl(relayUrl))
    throw new SynloqError("INVALID_INPUT", "relayUrl must be an explicit HTTP loopback origin");
  const projectRoot = await realpath(options.projectRoot);
  const language = await resolveLanguage(projectRoot, options.language);

  const paths = await projectPaths(projectRoot, options.synloqHome);
  const stateStore = new TeamStateStore(paths.bindings);
  let state = await stateStore.read();
  if (state && (state.project !== project || state.projectRoot !== projectRoot)) {
    throw new SynloqError("INVALID_INPUT", "Synloq project state ownership does not match");
  }
  await assertPluginOwnership(resolve(options.pluginSourcePath), project, projectRoot);

  const participants: Participant[] = roles.map((role) => ({
    project,
    agentId: role.agentId,
    title: role.title,
    role: role.role,
  }));
  // Issue #32 (gap G1): merge into the existing manifest — init --role is
  // the add-role path and must not drop roles from previous runs.
  await mergeManifestParticipants(
    projectRoot,
    options.manifestParticipants ?? participants,
    language,
  );
  const credentials = new CredentialStore(
    projectRoot,
    paths.home,
    new FileSecurityAuditLog(auditLogPath(paths.home, paths.key)),
  );
  await credentials.ensureOperatorCredential(project);

  const used = new Map<string, string>();
  for (const [id, conversation] of Object.entries(state?.conversations ?? {})) {
    if (conversation.kind === "opencode") continue;
    used.set(conversation.conversationKey, id);
  }
  const bindings = new Map<string, KimiWorkTeamConversation>();
  let conversations: KimiWorkConversationSummary[] | undefined;
  const list = async (): Promise<KimiWorkConversationSummary[]> => {
    conversations = await listClientConversations(options.host, projectRoot);
    return conversations;
  };

  for (const role of roles) {
    const instructions = roleInstructions(role, language);
    const existing = state?.conversations[role.agentId];
    let conversation: KimiWorkConversationSummary;
    if (existing) {
      if (existing.kind === "opencode") {
        throw new SynloqError(
          "INVALID_INPUT",
          "role is already bound to an OpenCode session; re-initialize with --host opencode",
        );
      }
      conversation = exactConversation(await list(), existing.conversationKey, projectRoot);
    } else if (role.conversationKey) {
      conversation = exactConversation(await list(), role.conversationKey, projectRoot);
    } else {
      try {
        conversation = await options.host.create({
          agentId: "main",
          sessionKey: "agent:main:main",
          origin: "client",
          activate: false,
          workspacePath: projectRoot,
          clientInstructions: instructions,
        });
      } catch (error) {
        let candidates: KimiWorkConversationSummary[];
        try {
          candidates = (await list()).filter(
            (candidate) =>
              eligible(candidate, projectRoot) &&
              candidate.clientInstructions === instructions &&
              !used.has(candidate.conversationKey),
          );
        } catch {
          throw new SynloqError(
            "DELIVERY_UNCERTAIN",
            `Kimi Work chat creation for ${role.agentId} is uncertain`,
          );
        }
        if (candidates.length !== 1) throw error;
        conversation = candidates[0]!;
      }
    }

    const owner = used.get(conversation.conversationKey);
    if (owner && owner !== role.agentId) {
      throw new SynloqError("INVALID_INPUT", "one conversation cannot belong to multiple roles");
    }
    const nextBinding = binding(role, conversation, projectRoot);
    used.set(nextBinding.conversationKey, role.agentId);
    bindings.set(role.agentId, nextBinding);
    state = await stateStore.update((current): TeamState => {
      const base: TeamState = current ?? {
        version: 1,
        project,
        projectRoot,
        conversations: {},
      };
      return {
        ...base,
        project,
        projectRoot,
        pluginSourcePath: resolve(options.pluginSourcePath),
        conversations: { ...base.conversations, [role.agentId]: nextBinding },
      };
    });
    conversations = undefined;
  }

  const renderedRoles: RenderPluginRole[] = [];
  const initializedRoles: InitializedRole[] = [];
  for (const role of roles) {
    const roleBinding = bindings.get(role.agentId);
    if (!roleBinding) throw new SynloqError("INVALID_INPUT", "role binding was not initialized");
    const credential = await credentials.ensureCredential(project, role.agentId);
    const configPath = join(paths.runtime, "mcp", `${role.agentId}.json`);
    await writeJsonAtomic(
      configPath,
      roleRuntimeConfig({
        project,
        relayUrl,
        projectKey: paths.key,
        language,
        projectRoot,
        configDir: dirname(configPath),
        agentId: role.agentId,
        binding: roleBinding,
      }),
    );
    renderedRoles.push({ role, binding: roleBinding, configPath });
    initializedRoles.push({
      agentId: role.agentId,
      conversationKey: roleBinding.conversationKey,
      configPath,
      credentialPath: credential.tokenPath,
    });
  }

  const rendered = await renderKimiWorkPlugin({
    ...(options.templatePath ? { templatePath: options.templatePath } : {}),
    pluginSourcePath: resolve(options.pluginSourcePath),
    ...(options.pluginsRegistryPath ? { pluginsRegistryPath: options.pluginsRegistryPath } : {}),
    project,
    projectRoot,
    projectKey: paths.key,
    runtimeEntrypoint: options.runtimeEntrypoint,
    roles: renderedRoles,
    language,
  });
  // The existing result field also signals an agent-definition update.
  const channelsChanged =
    rendered.previousVersion !== undefined && rendered.previousVersion !== rendered.version;
  // Fail-loud operator guidance (issue #36 a): say exactly what changed and
  // what to press, instead of a bare registrationRequired flag.
  const digestOf = (version: string) => version.split(".").pop() ?? version;
  const nextStep =
    rendered.previousVersion === undefined
      ? "Press Install/Update in Kimi Work to install the generated plugin, then restart the client so the role channels start."
      : channelsChanged
        ? `Plugin content changed (digest ${digestOf(rendered.previousVersion)} -> ${digestOf(rendered.version)}). Press Install/Update in Kimi Work. The relay and role tokens need no restart.`
        : "Plugin content unchanged. No Install/Update is needed.";
  return {
    project,
    manifestPath: join(projectRoot, "synloq.yaml"),
    statePath: paths.bindings,
    pluginSourcePath: resolve(options.pluginSourcePath),
    registrationRequired: true,
    pluginVersion: rendered.version,
    ...(rendered.previousVersion ? { previousPluginVersion: rendered.previousVersion } : {}),
    channelsChanged,
    nextStep,
    roles: initializedRoles,
  };
}

export type {
  InitializeTeamOptions,
  InitializeTeamResult,
  InitializedRole,
  KimiWorkInitHost,
  RoleInput,
} from "./types.js";
