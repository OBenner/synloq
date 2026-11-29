#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { z } from "zod";
import { CredentialStore } from "../config/credentials.js";
import { loadManifest } from "../config/manifest.js";
import { SynloqError } from "../domain/errors.js";
import { PROTOCOL_VERSION } from "../domain/session.js";
import { OpencodeApiClient, type OpenCodeSessionHost } from "../host/opencode/client.js";
import { discoverOpenCodeHost } from "../host/opencode/discovery.js";
import { startMcpStdio } from "../mcp/stdio.js";
import { RelayHttpClient } from "../transport/http-client.js";
import {
  runStandaloneClaudeHook,
  runStandaloneCodexHook,
  startStandaloneAdapter,
  type StandaloneAdapterHandle,
} from "./adapter.js";
import {
  claimCommand,
  claimIssueCommand,
  doctorCommand,
  inboxCommand,
  listCommand,
  pauseCommand,
  removeRoleCommand,
  replaceSessionCommand,
  resumeCommand,
  revokeTokenCommand,
  rotateTokenCommand,
  sendCommand,
  serveCommand,
  statusCommand,
} from "./commands.js";
import { relayTitle, setProcessTitle } from "./process-title.js";
import { formatDoctorReport } from "./doctor.js";
import { upgradeCheck } from "./upgrade-check.js";
import type { ClaudeHookIo } from "./claude-hook.js";
import { projectPaths } from "../config/paths.js";
import { formatStatusReport } from "./status.js";
import { runRelaySupervisor } from "./relay-supervisor.js";
import { installRelaySupervisorTask } from "./relay-supervisor-install.js";
import { runGenericInit, type GenericInitDependencies } from "./init-cli.js";
import { reverifyClaudeNudgeCommand } from "./claude-reverify.js";

interface Output {
  write(chunk: string): boolean;
}

export interface CliIo {
  stdout: Output;
  stderr: Output;
}

export interface MainDependencies extends GenericInitDependencies {
  startMcp?: (configPath: string) => Promise<unknown>;
  startAdapter?: (configPath: string) => Promise<StandaloneAdapterHandle>;
  runHook?: (configPath: string, io?: ClaudeHookIo) => Promise<void>;
  runCodexHook?: (configPath: string) => Promise<void>;
  waitForShutdown?: () => Promise<void>;
}

const commandNames = [
  "init",
  "serve",
  "mcp",
  "adapter",
  "claude-hook",
  "claude-reverify",
  "codex-hook",
  "list",
  "inbox",
  "send",
  "pause",
  "resume",
  "replace-session",
  "rotate-token",
  "revoke-token",
  "remove-role",
  "claim",
  "claim-issue",
  "doctor",
  "status",
  "relay-supervisor",
] as const;

type CommandName = (typeof commandNames)[number];
type Values = object;

const relayOptions: NonNullable<ParseArgsConfig["options"]> = {
  "project-root": { type: "string" },
  "synloq-home": { type: "string" },
  "relay-url": { type: "string" },
  token: { type: "string" },
  credential: { type: "string" },
  help: { type: "boolean", short: "h" },
};

const helpText: Record<CommandName, string> = {
  init: "Usage: synloq init [--project-root <path>] [--role <id:title:role> ...] [--non-interactive]\n",
  serve:
    "Usage: synloq serve --project-root <path> [--synloq-home <path>] [--host <127.0.0.1|::1>] [--port <number>]\n",
  mcp: "Usage: synloq mcp --config <path>\n",
  adapter: "Usage: synloq adapter --config <path>\n",
  "claude-hook": "Usage: synloq claude-hook --config <path> [--host-timeout-ms <milliseconds>]\n",
  "claude-reverify":
    "Usage: synloq claude-reverify --project-root <path> --attempt-id <uuid> [--synloq-home <path>]\n",
  "codex-hook": "Usage: synloq codex-hook --config <path>\n",
  list: "Usage: synloq list [--project-root <path>] [--synloq-home <path>] --relay-url <url> (--token <token> | --credential <path>)\n",
  inbox:
    "Usage: synloq inbox [--project-root <path>] [--synloq-home <path>] --relay-url <url> (--token <token> | --credential <path>) [--cursor <cursor>] [--limit <1-100>] [--wait-ms <0-25000>]\n",
  send: "Usage: synloq send --project-root <path> --relay-url <url> (--token <role-token> | --credential <path>) --to <agent-id> --text <text> --idempotency-key <key> [--session-id <id>] [--expects-reply] [--synloq-home <path>]\n",
  pause:
    "Usage: synloq pause [--project-root <path>] [--synloq-home <path>] --relay-url <url> (--token <token> | --credential <path>) --scope <project|participant|thread> [--scope-id <id>]\n",
  resume:
    "Usage: synloq resume [--project-root <path>] [--synloq-home <path>] --relay-url <url> (--token <token> | --credential <path>) --scope <project|participant|thread> [--scope-id <id>]\n",
  "replace-session":
    "Usage: synloq replace-session [--project-root <path>] [--synloq-home <path>] --relay-url <url> (--token <token> | --credential <path>) --agent-id <id> --session-id <id> --protocol-version <number> --active-delivery <true|false> --state-reporting <true|false> --client-idempotency <true|false>\n",
  doctor:
    "Usage: synloq doctor --project-root <path> [--synloq-home <path>] [--repair] [--check-host] [--upgrade-check]\n  --upgrade-check: read-only preview of pending migrations and the upgrade path (issue #116)\n",
  status: "Usage: synloq status --project-root <path> [--synloq-home <path>] [--json]\n",
  "relay-supervisor":
    "Usage: synloq relay-supervisor --project-root <path> [--synloq-home <path>] [--relay-url <url>] [--install] [--task-name <name>]\n  --install: register the Windows Scheduled Task that runs the supervisor every 5 minutes (issue #180)\n",
  "rotate-token":
    "Usage: synloq rotate-token --project-root <path> --agent-id <id> --credential <operator-token-file> [--synloq-home <path>]\n",
  "revoke-token":
    "Usage: synloq revoke-token --project-root <path> --agent-id <id> --credential <operator-token-file> [--synloq-home <path>]\n",
  "remove-role":
    "Usage: synloq remove-role --project-root <path> --role <agent-id> --credential <operator-token-file> [--synloq-home <path>]\n",
  claim:
    "Usage: synloq claim --project-root <path> --code <synloq-claim-...> [--synloq-home <path>]\n",
  "claim-issue":
    "Usage: synloq claim-issue --project-root <path> --role <agent-id> [--synloq-home <path>]\n",
};

function invalid(message: string): never {
  throw new SynloqError("INVALID_INPUT", message);
}

function parse(command: CommandName, args: string[], options: ParseArgsConfig["options"]) {
  return parseArgs({ args, options: { ...options, help: { type: "boolean", short: "h" } } });
}

function value(values: Values, name: string): unknown {
  return Reflect.get(values, name);
}

function requiredString(values: Values, name: string): string {
  const result = value(values, name);
  if (typeof result !== "string" || result === "") invalid(`--${name} is required`);
  return result;
}

function optionalString(values: Values, name: string): string | undefined {
  const result = value(values, name);
  if (result === undefined) return undefined;
  if (typeof result !== "string" || result === "") invalid(`--${name} must not be empty`);
  return result;
}

// Every command that touches local Synloq state accepts --synloq-home and
// resolves it exactly like `synloq init` does (init-cli.ts).
function synloqHomeOption(values: Values): { synloqHome?: string } {
  const home = optionalString(values, "synloq-home");
  return home ? { synloqHome: resolve(home) } : {};
}

function numberOption(values: Values, name: string, fallback: number, maximum: number): number {
  const raw = optionalString(values, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) invalid(`--${name} must be an integer`);
  const result = Number(raw);
  if (!Number.isSafeInteger(result) || result > maximum) {
    invalid(`--${name} must be between 0 and ${maximum}`);
  }
  return result;
}

function booleanOption(values: Values, name: string): boolean {
  const raw = requiredString(values, name);
  if (raw !== "true" && raw !== "false") invalid(`--${name} must be true or false`);
  return raw === "true";
}

async function tokenFrom(values: Values): Promise<string> {
  const token = optionalString(values, "token");
  const credential = optionalString(values, "credential");
  if ((token === undefined) === (credential === undefined)) {
    invalid("exactly one of --token or --credential is required");
  }
  if (token !== undefined) return token;
  const result = (await readFile(credential as string, "utf8")).trim();
  if (!result) invalid("credential file is empty");
  return result;
}

async function clientFrom(values: Values): Promise<{ client: RelayHttpClient }> {
  const token = await tokenFrom(values);
  const projectRoot = resolve(optionalString(values, "project-root") ?? process.cwd());
  const project = (await loadManifest(projectRoot))[0]?.project;
  if (!project) invalid("Synloq manifest has no project");
  const context = await new CredentialStore(
    projectRoot,
    synloqHomeOption(values).synloqHome,
  ).authenticate(project, token);
  return {
    client: new RelayHttpClient(requiredString(values, "relay-url"), () => token, context),
  };
}

function writeJson(io: CliIo, result: unknown): void {
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function pauseInput(values: Values): {
  scope: "project" | "participant" | "thread";
  scopeId: string;
} {
  const scope = requiredString(values, "scope");
  if (scope !== "project" && scope !== "participant" && scope !== "thread") {
    invalid("--scope must be project, participant, or thread");
  }
  const scopeId = optionalString(values, "scope-id") ?? "";
  if (scope !== "project" && scopeId === "") invalid("--scope-id is required for this scope");
  if (scope === "project" && scopeId !== "") invalid("--scope-id is only valid for a named scope");
  return { scope, scopeId };
}

function waitForSignal(): Promise<void> {
  return new Promise((resolveSignal) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolveSignal();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

async function execute(
  command: CommandName,
  args: string[],
  io: CliIo,
  dependencies: MainDependencies,
): Promise<void> {
  if (command === "init") {
    await runGenericInit(args, io, dependencies);
    return;
  }

  if (command === "doctor") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "synloq-home": { type: "string" },
      repair: { type: "boolean" },
      "check-host": { type: "boolean" },
      "upgrade-check": { type: "boolean" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    // Issue #116: read-only upgrade preview — schema drift and the 3-command
    // upgrade path without touching the database.
    if (value(values, "upgrade-check") === true) {
      const paths = await projectPaths(
        requiredString(values, "project-root"),
        synloqHomeOption(values).synloqHome,
      );
      const report = await upgradeCheck({ databasePath: paths.database });
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }
    // Issue #32 (W6): liveness probes need the OpenCode service; discovery
    // failure must not break doctor — the report marks sessions "unknown".
    let openCodeHost: OpenCodeSessionHost | undefined;
    if (value(values, "check-host") === true) {
      try {
        const discovered = await discoverOpenCodeHost();
        openCodeHost = new OpencodeApiClient(discovered.baseUrl, {
          ...(discovered.authToken !== undefined ? { authToken: discovered.authToken } : {}),
        });
      } catch {
        openCodeHost = undefined;
      }
    }
    io.stdout.write(
      `${formatDoctorReport(
        await doctorCommand({
          projectRoot: requiredString(values, "project-root"),
          ...(value(values, "repair") === true ? { repair: true } : {}),
          ...(value(values, "check-host") === true ? { checkHost: true } : {}),
          ...(openCodeHost ? { openCodeHost } : {}),
          ...synloqHomeOption(values),
        }),
      )}\n`,
    );
    return;
  }

  if (command === "relay-supervisor") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "synloq-home": { type: "string" },
      "relay-url": { type: "string" },
      install: { type: "boolean" },
      "task-name": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const relayUrl = optionalString(values, "relay-url");
    if (value(values, "install") === true) {
      const taskName = optionalString(values, "task-name");
      const outcome = await installRelaySupervisorTask({
        projectRoot: requiredString(values, "project-root"),
        ...synloqHomeOption(values),
        ...(relayUrl ? { relayUrl } : {}),
        ...(taskName ? { taskName } : {}),
      });
      io.stdout.write(`relay-supervisor install: ${outcome}\n`);
      return;
    }
    const outcome = await runRelaySupervisor({
      projectRoot: requiredString(values, "project-root"),
      ...synloqHomeOption(values),
      ...(relayUrl ? { relayUrl } : {}),
    });
    io.stdout.write(`relay-supervisor: ${outcome}\n`);
    return;
  }
  if (command === "status") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "synloq-home": { type: "string" },
      json: { type: "boolean" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const report = await statusCommand({
      projectRoot: requiredString(values, "project-root"),
      ...synloqHomeOption(values),
    });
    io.stdout.write(
      value(values, "json") === true
        ? `${JSON.stringify(report, null, 2)}\n`
        : `${formatStatusReport(report)}\n`,
    );
    return;
  }

  if (command === "rotate-token" || command === "revoke-token") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "agent-id": { type: "string" },
      credential: { type: "string" },
      "synloq-home": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const options = {
      projectRoot: requiredString(values, "project-root"),
      agentId: requiredString(values, "agent-id"),
      operatorCredentialPath: requiredString(values, "credential"),
      ...synloqHomeOption(values),
    };
    const operation = command === "rotate-token" ? rotateTokenCommand : revokeTokenCommand;
    writeJson(io, await operation(options));
    return;
  }

  if (command === "remove-role") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      role: { type: "string" },
      credential: { type: "string" },
      "synloq-home": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    // The OpenCode session can be deleted only while the service is
    // reachable; when discovery fails the command proceeds and reports the
    // session as skipped-host-unavailable (the credential revocation and
    // manifest removal are the security-relevant parts).
    let openCodeHost: OpenCodeSessionHost | undefined;
    try {
      const discovered = await discoverOpenCodeHost();
      openCodeHost = new OpencodeApiClient(discovered.baseUrl, {
        ...(discovered.authToken !== undefined ? { authToken: discovered.authToken } : {}),
      });
    } catch {
      openCodeHost = undefined;
    }
    writeJson(
      io,
      await removeRoleCommand({
        projectRoot: requiredString(values, "project-root"),
        agentId: requiredString(values, "role"),
        operatorCredentialPath: requiredString(values, "credential"),
        ...synloqHomeOption(values),
        ...(openCodeHost ? { openCodeHost } : {}),
      }),
    );
    return;
  }

  if (command === "claim") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      code: { type: "string" },
      "synloq-home": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    writeJson(
      io,
      await claimCommand({
        projectRoot: requiredString(values, "project-root"),
        code: requiredString(values, "code"),
        ...synloqHomeOption(values),
      }),
    );
    return;
  }

  if (command === "claim-issue") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      role: { type: "string" },
      "synloq-home": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    writeJson(
      io,
      await claimIssueCommand({
        projectRoot: requiredString(values, "project-root"),
        agentId: requiredString(values, "role"),
        ...synloqHomeOption(values),
      }),
    );
    return;
  }

  if (command === "mcp") {
    const { values } = parse(command, args, { config: { type: "string" } });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    await (dependencies.startMcp ?? startMcpStdio)(requiredString(values, "config"));
    return;
  }

  if (command === "claude-hook") {
    const { values } = parse(command, args, {
      config: { type: "string" },
      "host-timeout-ms": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const timeout = optionalString(values, "host-timeout-ms");
    const runHook = dependencies.runHook ?? runStandaloneClaudeHook;
    const configPath = requiredString(values, "config");
    if (timeout === undefined) {
      await runHook(configPath);
    } else {
      const hostTimeoutMs = Number(timeout);
      if (!Number.isSafeInteger(hostTimeoutMs) || hostTimeoutMs <= 1_000) {
        invalid("--host-timeout-ms must be an integer above 1000");
      }
      await runHook(configPath, { hostTimeoutMs });
    }
    return;
  }

  if (command === "codex-hook") {
    const { values } = parse(command, args, { config: { type: "string" } });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    await (dependencies.runCodexHook ?? runStandaloneCodexHook)(requiredString(values, "config"));
    return;
  }

  if (command === "claude-reverify") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "attempt-id": { type: "string" },
      "synloq-home": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    writeJson(
      io,
      await reverifyClaudeNudgeCommand({
        projectRoot: requiredString(values, "project-root"),
        attemptId: requiredString(values, "attempt-id"),
        ...synloqHomeOption(values),
      }),
    );
    return;
  }

  if (command === "adapter") {
    const { values } = parse(command, args, { config: { type: "string" } });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const handle = await (dependencies.startAdapter ?? startStandaloneAdapter)(
      requiredString(values, "config"),
    );
    try {
      await (dependencies.waitForShutdown ?? waitForSignal)();
    } finally {
      await handle.close();
    }
    return;
  }

  if (command === "serve") {
    const { values } = parse(command, args, {
      "project-root": { type: "string" },
      "synloq-home": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const host = optionalString(values, "host");
    const handle = await serveCommand({
      projectRoot: requiredString(values, "project-root"),
      ...synloqHomeOption(values),
      ...(host ? { host } : {}),
      port: numberOption(values, "port", 0, 65_535),
    });
    const port = Number(new URL(handle.baseUrl).port);
    if (Number.isSafeInteger(port) && port > 0) setProcessTitle(relayTitle(port));
    writeJson(io, { relayUrl: handle.baseUrl });
    try {
      await (dependencies.waitForShutdown ?? waitForSignal)();
    } finally {
      await handle.close();
    }
    return;
  }

  if (command === "list") {
    const { values } = parse(command, args, relayOptions);
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const { client } = await clientFrom(values);
    writeJson(io, await listCommand(client));
    return;
  }

  if (command === "inbox") {
    const { values } = parse(command, args, {
      ...relayOptions,
      cursor: { type: "string" },
      limit: { type: "string" },
      "wait-ms": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const { client } = await clientFrom(values);
    const limit = numberOption(values, "limit", 50, 100);
    if (limit < 1) invalid("--limit must be between 1 and 100");
    const waitMs = numberOption(values, "wait-ms", 0, 25_000);
    const cursor = optionalString(values, "cursor");
    writeJson(io, await inboxCommand(client, { limit, waitMs, ...(cursor ? { cursor } : {}) }));
    return;
  }

  if (command === "send") {
    const { values } = parse(command, args, {
      ...relayOptions,
      "project-root": { type: "string" },
      "synloq-home": { type: "string" },
      to: { type: "string" },
      text: { type: "string" },
      "idempotency-key": { type: "string" },
      "session-id": { type: "string" },
      "expects-reply": { type: "boolean" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    requiredString(values, "project-root");
    const { client } = await clientFrom(values);
    writeJson(
      io,
      await sendCommand(client, {
        to: requiredString(values, "to"),
        text: requiredString(values, "text"),
        expectsReply: value(values, "expects-reply") === true,
        idempotencyKey: requiredString(values, "idempotency-key"),
        sessionId: optionalString(values, "session-id"),
      }),
    );
    return;
  }

  if (command === "pause" || command === "resume") {
    const { values } = parse(command, args, {
      ...relayOptions,
      scope: { type: "string" },
      "scope-id": { type: "string" },
    });
    if (value(values, "help")) {
      io.stdout.write(helpText[command]);
      return;
    }
    const { client } = await clientFrom(values);
    const operation = command === "pause" ? pauseCommand : resumeCommand;
    writeJson(io, await operation(client, pauseInput(values)));
    return;
  }

  const { values } = parse(command, args, {
    ...relayOptions,
    "agent-id": { type: "string" },
    "session-id": { type: "string" },
    "protocol-version": { type: "string" },
    "active-delivery": { type: "string" },
    "state-reporting": { type: "string" },
    "client-idempotency": { type: "string" },
  });
  if (value(values, "help")) {
    io.stdout.write(helpText[command]);
    return;
  }
  const { client } = await clientFrom(values);
  const protocolVersion = numberOption(values, "protocol-version", PROTOCOL_VERSION, 1_000_000);
  if (protocolVersion < 1) invalid("--protocol-version must be positive");
  writeJson(
    io,
    await replaceSessionCommand(client, {
      agentId: requiredString(values, "agent-id"),
      sessionId: requiredString(values, "session-id"),
      protocolVersion,
      capabilities: {
        activeDelivery: booleanOption(values, "active-delivery"),
        stateReporting: booleanOption(values, "state-reporting"),
        clientIdempotency: booleanOption(values, "client-idempotency"),
      },
    }),
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof SynloqError) return error.message;
  if (error instanceof z.ZodError) return "command input validation failed";
  if (error instanceof TypeError) return error.message;
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.message;
  }
  return "command failed";
}

export async function runMain(
  argv: string[] = process.argv.slice(2),
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  dependencies: MainDependencies = {},
): Promise<number> {
  const command = argv[0];
  if (command === "--help" || command === "-h" || command === undefined) {
    io.stdout.write(`Usage: synloq <command> [options]\nCommands: ${commandNames.join(", ")}\n`);
    return command === undefined ? 1 : 0;
  }
  if (!commandNames.includes(command as CommandName)) {
    io.stderr.write(`synloq: unknown command: ${command}\n`);
    return 1;
  }

  try {
    await execute(command as CommandName, argv.slice(1), io, dependencies);
    return 0;
  } catch (error) {
    io.stderr.write(`synloq: ${errorMessage(error)}\n`);
    return 1;
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(resolve(entryPath)).href) {
  process.exitCode = await runMain();
}
