import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { SynloqError } from "../domain/errors.js";

/**
 * Product-level installer for the relay supervisor (issue #180): registers the
 * Windows Scheduled Task that runs `synloq relay-supervisor` every 5 minutes,
 * replacing the repository-only scripts/install-relay-supervisor.ps1 for npm
 * users. Idempotent: an existing task with the same name is left untouched.
 * Never touches serve.lock, the database, or any Synloq state — the only side
 * effect is the schtasks call itself.
 */

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Injectable process runner so tests never touch the real scheduler. */
export type ExecRunner = (file: string, args: string[]) => Promise<ExecResult>;

export interface SupervisorInstallOptions {
  projectRoot: string;
  synloqHome?: string;
  relayUrl?: string;
  taskName?: string;
  /** Defaults to process.execPath. */
  nodePath?: string;
  /** Defaults to this package's own CLI entry — works from a clean npm install. */
  cliPath?: string;
  /** Injectable for tests; only "win32" is supported. */
  platform?: string;
  run?: ExecRunner;
  /** Injectable for hermetic tests; defaults to existsSync. */
  pathExists?: (path: string) => boolean;
  warn?: (message: string) => void;
}

export type SupervisorInstallOutcome = "installed" | "already-installed";

const DEFAULT_TASK_NAME = "SynloqRelaySupervisor";
const DEFAULT_RELAY_URL = "http://127.0.0.1:4100";
const INTERVAL_MINUTES = 5;

function defaultRun(file: string, args: string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as { code?: unknown }).code;
        // A numeric code means the process ran and exited non-zero; anything
        // else (ENOENT, …) is a spawn failure.
        if (typeof code === "number") {
          resolve({ code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        reject(error);
        return;
      }
      resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * schtasks /tr parsing breaks on unescaped spaces, so the node binary goes in
 * as its 8.3 short name (same approach as the retired ps1 installer, #177).
 */
async function resolveShortPath(
  path: string,
  run: ExecRunner,
  pathExists: (path: string) => boolean,
): Promise<string> {
  try {
    const result = await run("cmd.exe", ["/d", "/c", `for %I in ("${path}") do @echo %~sI`]);
    const short = result.stdout.trim().split(/\r?\n/)[0] ?? "";
    if (short !== "" && pathExists(short)) return short;
  } catch {
    // Fall through to the long path.
  }
  return path;
}

export async function installRelaySupervisorTask(
  options: SupervisorInstallOptions,
): Promise<SupervisorInstallOutcome> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new SynloqError(
      "INVALID_INPUT",
      `relay-supervisor --install supports Windows (schtasks) only; on ${platform} register ` +
        `\`synloq relay-supervisor --project-root <path>\` with your own scheduler (cron/systemd) instead`,
    );
  }

  const run = options.run ?? defaultRun;
  const warn = options.warn ?? ((message: string) => console.error(`warning: ${message}`));
  const taskName = options.taskName ?? DEFAULT_TASK_NAME;
  const relayUrl = options.relayUrl ?? DEFAULT_RELAY_URL;
  const cliPath = options.cliPath ?? fileURLToPath(new URL("./main.js", import.meta.url));

  // Idempotency: an existing task with the same name is left untouched.
  const query = await run("schtasks.exe", ["/query", "/tn", taskName]);
  if (query.code === 0) return "already-installed";

  const nodePath = await resolveShortPath(
    options.nodePath ?? process.execPath,
    run,
    options.pathExists ?? existsSync,
  );

  // Spaced paths cannot be made quoting-safe for schtasks /tr — warn loudly
  // instead of silently registering a broken task (the #177 case).
  if (nodePath.includes(" ")) {
    warn(
      `node path still contains spaces (8.3 short names may be disabled on this volume): ` +
        `${nodePath} — the scheduled task may fail to start the relay`,
    );
  }
  for (const [label, value] of [
    ["project root", options.projectRoot],
    ["synloq CLI", cliPath],
    ["synloq home", options.synloqHome ?? ""],
  ] as const) {
    if (value !== "" && value.includes(" ")) {
      warn(
        `${label} contains spaces: ${value} — this is not supported by schtasks /tr quoting; ` +
          `move the path or install Synloq to a spaceless location`,
      );
    }
  }

  let command =
    `"${nodePath}" "${cliPath}" relay-supervisor ` +
    `--project-root "${options.projectRoot}" --relay-url "${relayUrl}"`;
  if (options.synloqHome) command += ` --synloq-home "${options.synloqHome}"`;

  const create = await run("schtasks.exe", [
    "/create",
    "/tn",
    taskName,
    "/tr",
    command,
    "/sc",
    "minute",
    "/mo",
    String(INTERVAL_MINUTES),
  ]);
  if (create.code !== 0) {
    const detail = create.stderr.trim() || create.stdout.trim();
    const error = new Error(
      `schtasks /create failed with exit code ${create.code}${detail ? `: ${detail}` : ""}`,
    );
    (error as NodeJS.ErrnoException).code = "SCHTASKS_FAILED";
    throw error;
  }
  return "installed";
}
