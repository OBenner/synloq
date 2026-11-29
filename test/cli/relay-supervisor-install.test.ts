import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installRelaySupervisorTask,
  type ExecResult,
  type SupervisorInstallOptions,
} from "../../src/cli/relay-supervisor-install.js";

interface Call {
  file: string;
  args: string[];
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function fixture(
  handler: (call: Call) => ExecResult,
  overrides: Partial<SupervisorInstallOptions> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "synloq-install-"));
  dirs.push(root);
  const calls: Call[] = [];
  const warnings: string[] = [];
  const options: SupervisorInstallOptions = {
    projectRoot: root,
    platform: "win32",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\pnpm-global\\synloq\\dist\\cli\\main.js",
    run: async (file, args) => {
      calls.push({ file, args });
      return handler({ file, args });
    },
    pathExists: () => true,
    warn: (message) => warnings.push(message),
    ...overrides,
  };
  return { root, calls, warnings, options };
}

/** Default scheduler double: no task yet, create succeeds, short name resolves. */
const happyPath = (call: Call): ExecResult => {
  if (call.file === "schtasks.exe" && call.args[0] === "/query") {
    return { code: 1, stdout: "", stderr: "ERROR: not found" };
  }
  if (call.file === "cmd.exe")
    return { code: 0, stdout: "C:\\PROGRA~1\\nodejs\\node.exe\r\n", stderr: "" };
  return { code: 0, stdout: "SUCCESS", stderr: "" };
};

describe("relay-supervisor --install (#180)", () => {
  it("registers the task every 5 minutes with the supervisor argv", async () => {
    const { calls, options } = fixture(happyPath);

    const outcome = await installRelaySupervisorTask(options);

    expect(outcome).toBe("installed");
    const createCall = calls.find((c) => c.file === "schtasks.exe" && c.args[0] === "/create");
    expect(createCall).toBeDefined();
    const args = createCall!.args;
    expect(args).toContain("/tn");
    expect(args[args.indexOf("/tn") + 1]).toBe("SynloqRelaySupervisor");
    expect(args).toContain("/sc");
    expect(args[args.indexOf("/sc") + 1]).toBe("minute");
    expect(args[args.indexOf("/mo") + 1]).toBe("5");
    const tr = args[args.indexOf("/tr") + 1];
    expect(tr).toContain("relay-supervisor");
    expect(tr).toContain(`--project-root "${options.projectRoot}"`);
    expect(tr).toContain('--relay-url "http://127.0.0.1:4100"');
    // The 8.3 short name is used, not the spaced "Program Files" path.
    expect(tr).toContain('"C:\\PROGRA~1\\nodejs\\node.exe"');
    expect(tr).not.toContain("Program Files");
  });

  it("is idempotent: an existing task is left untouched", async () => {
    const { calls, options } = fixture(() => ({ code: 0, stdout: "", stderr: "" }));

    const outcome = await installRelaySupervisorTask(options);

    expect(outcome).toBe("already-installed");
    expect(calls).toHaveLength(1); // only the /query probe
    expect(calls[0]!.args).toEqual(["/query", "/tn", "SynloqRelaySupervisor"]);
  });

  it("passes --synloq-home and a custom task name through to the task command", async () => {
    const { calls, options } = fixture(happyPath, {
      synloqHome: "D:\\synloq-home",
      taskName: "MySupervisor",
      relayUrl: "http://127.0.0.1:4200",
    });

    await installRelaySupervisorTask(options);

    const create = calls.find((c) => c.file === "schtasks.exe" && c.args[0] === "/create")!;
    expect(create.args[create.args.indexOf("/tn") + 1]).toBe("MySupervisor");
    const tr = create.args[create.args.indexOf("/tr") + 1];
    expect(tr).toContain('--synloq-home "D:\\synloq-home"');
    expect(tr).toContain('--relay-url "http://127.0.0.1:4200"');
  });

  it("warns when the node path stays spaced (8.3 disabled) — the #177 case", async () => {
    const spaced = "C:\\Spaced Node\\node.exe";
    const { warnings, options } = fixture(
      (call) =>
        call.file === "cmd.exe"
          ? { code: 0, stdout: `${spaced}\r\n`, stderr: "" } // short name unresolved
          : happyPath(call),
      { nodePath: spaced },
    );

    const outcome = await installRelaySupervisorTask(options);

    expect(outcome).toBe("installed"); // warns, does not fail
    expect(warnings.some((w) => w.includes("node path still contains spaces"))).toBe(true);
  });

  it("warns on spaced project root and synloq home (#177 coverage)", async () => {
    const root = mkdtempSync(join(tmpdir(), "synloq-install-"));
    dirs.push(root);
    const spacedRoot = join(root, "spaced root");
    const { warnings, options } = fixture(happyPath, {
      projectRoot: spacedRoot,
      synloqHome: join(root, "spaced home"),
    });

    await installRelaySupervisorTask(options);

    expect(warnings.some((w) => w.includes("project root contains spaces"))).toBe(true);
    expect(warnings.some((w) => w.includes("synloq home contains spaces"))).toBe(true);
  });

  it("rejects non-Windows platforms explicitly, without any scheduler call", async () => {
    const { calls, options } = fixture(happyPath, { platform: "linux" });

    await expect(installRelaySupervisorTask(options)).rejects.toThrow(/supports Windows.*only/);
    expect(calls).toHaveLength(0);
  });

  it("surfaces a schtasks /create failure with the exit code", async () => {
    const { options } = fixture((call) => {
      if (call.args[0] === "/create") return { code: 5, stdout: "", stderr: "Access is denied." };
      return happyPath(call);
    });

    await expect(installRelaySupervisorTask(options)).rejects.toThrow(
      /exit code 5.*Access is denied/,
    );
  });

  it("writes nothing into the synloq home (no locks, no state)", async () => {
    const root = mkdtempSync(join(tmpdir(), "synloq-install-"));
    dirs.push(root);
    const home = join(root, "home");
    const { options } = fixture(happyPath, { synloqHome: home });

    await installRelaySupervisorTask(options);

    expect(() => readdirSync(home)).toThrow(); // the directory was never created
  });
});
