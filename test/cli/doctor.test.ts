import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../../src/adapters/types.js";
import { doctorCommand } from "../../src/cli/commands.js";
import { createDoctorReport, formatDoctorReport, type DoctorReport } from "../../src/cli/doctor.js";
import { CredentialStore } from "../../src/config/credentials.js";
import { projectPaths } from "../../src/config/paths.js";
import type { Participant } from "../../src/domain/message.js";
import { PROTOCOL_VERSION } from "../../src/domain/session.js";
import { SQLiteMessageStore } from "../../src/storage/message-store.js";
import { SessionStore } from "../../src/storage/session-store.js";
import { auditLogPath } from "../../src/relay/audit-log.js";
import { statusCommand } from "../../src/cli/commands.js";
import { formatStatusReport } from "../../src/cli/status.js";

const PROJECT = "verdicta";
const secretMessageBody = "secret-message-body-do-not-print";
const secretToken = "secret-operator-token-do-not-print";
const participants: Participant[] = [
  {
    project: PROJECT,
    agentId: "cto",
    title: "CTO",
    role: "Technical strategy",
  },
  {
    project: PROJECT,
    agentId: "arch",
    title: "Architect",
    role: "Architecture review",
  },
];
const manifest = `project: verdicta
agents:
  cto:
    title: CTO
    role: Technical strategy
  arch:
    title: Architect
    role: Architecture review
`;

interface Fixture {
  root: string;
  home: string;
  databasePath: string;
  messages: SQLiteMessageStore;
  sessions: SessionStore;
  clock: Clock;
  advance: (milliseconds: number) => void;
}

let fixture: Fixture;
const temporaryDirectories: string[] = [];

it("shows the last OpenCode MCP registration conflict beyond the audit display tail and clears it on registration", async () => {
  const paths = await projectPaths(fixture.root, fixture.home);
  const path = auditLogPath(paths.home, paths.key);
  const denied = {
    at: "2026-11-10T00:00:00.000Z",
    project: PROJECT,
    agentId: "arch",
    action: "registerSession",
    decision: "deny",
    reasonCode: "DUPLICATE_SESSION",
    detail: "live owner (attempted session 'ses_arch', surface 'opencode-mcp')",
  };
  await writeFile(path, `${JSON.stringify(denied)}\n`);
  for (let i = 0; i < 25; i++)
    await appendFile(path, `${JSON.stringify({ ...denied, action: "inbox" })}\n`);
  let report = await doctorCommand({ projectRoot: fixture.root, synloqHome: fixture.home });
  expect(report.participants.find((p) => p.agentId === "arch")?.openCodeRegistration).toEqual({
    state: "blocked",
    at: denied.at,
    reasonCode: "DUPLICATE_SESSION",
  });
  await appendFile(
    path,
    `${JSON.stringify({ ...denied, decision: "accept", reasonCode: "REGISTERED" })}\n`,
  );
  report = await doctorCommand({ projectRoot: fixture.root, synloqHome: fixture.home });
  expect(report.participants.find((p) => p.agentId === "arch")?.openCodeRegistration?.state).toBe(
    "registered",
  );
});

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "synloq-doctor-project-"));
  const home = await mkdtemp(join(tmpdir(), "synloq-doctor-home-"));
  temporaryDirectories.push(root, home);
  await writeFile(join(root, "synloq.yaml"), manifest, "utf8");
  vi.stubEnv("SYNLOQ_HOME", home);
  let now = Date.parse("2026-11-10T00:00:00.000Z");
  const clock: Clock = { now: () => now };
  const paths = await projectPaths(root);
  fixture = {
    root,
    home,
    databasePath: paths.database,
    messages: new SQLiteMessageStore(paths.database),
    sessions: new SessionStore(paths.database, clock),
    clock,
    advance: (milliseconds) => {
      now += milliseconds;
    },
  };
});

afterEach(async () => {
  fixture.sessions.close();
  fixture.messages.close();
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

function report(): DoctorReport {
  return createDoctorReport({
    project: PROJECT,
    participants,
    databasePath: fixture.databasePath,
    messages: fixture.messages,
    sessions: fixture.sessions,
    clock: fixture.clock,
  });
}

async function captureDoctor(): Promise<string> {
  return formatDoctorReport(
    await doctorCommand({ projectRoot: fixture.root, clock: fixture.clock }),
  );
}

describe("DoctorReport", () => {
  it("surfaces the latest directory degradation from the audit log", async () => {
    const paths = await projectPaths(fixture.root);
    const auditPath = auditLogPath(paths.home, paths.key);
    await mkdir(dirname(auditPath), { recursive: true });
    await writeFile(
      auditPath,
      `${JSON.stringify({
        at: "2026-11-10T00:00:00.000Z",
        project: PROJECT,
        agentId: "relay",
        action: "directory",
        decision: "degraded",
        reasonCode: "INVALID_INPUT",
        detail: "manifest does not match the version 1 schema",
      })}\n`,
    );

    const result = await doctorCommand({ projectRoot: fixture.root, clock: fixture.clock });
    expect(result.directory).toEqual({
      state: "degraded",
      since: "2026-11-10T00:00:00.000Z",
      reason: "INVALID_INPUT: manifest does not match the version 1 schema",
    });
    await appendFile(
      auditPath,
      (JSON.stringify({ action: "send", project: PROJECT }) + "\n").repeat(25),
    );
    const degraded = await statusCommand({ projectRoot: fixture.root });
    expect(formatStatusReport(degraded)).toContain("directory degraded since");
    expect((await doctorCommand({ projectRoot: fixture.root })).directory?.state).toBe("degraded");
    await appendFile(
      auditPath,
      JSON.stringify({
        at: "2026-11-10T00:01:00.000Z",
        project: PROJECT,
        agentId: "relay",
        action: "directory",
        decision: "accept",
        reasonCode: "RECOVERED",
        detail: "recovered",
      }) + "\n",
    );
    expect((await doctorCommand({ projectRoot: fixture.root })).directory?.state).toBe("ok");
    const recovered = await statusCommand({ projectRoot: fixture.root });
    expect(recovered.directory?.state).toBe("ok");
    expect(formatStatusReport(recovered)).not.toContain("directory degraded");
  });

  it("flags a stale installed plugin copy from the team state source (issue #36)", async () => {
    const paths = await projectPaths(fixture.root);
    const source = join(fixture.home, "plugin-source");
    const installed = join(fixture.home, "installed", "synloq");
    await mkdir(source, { recursive: true });
    await mkdir(installed, { recursive: true });
    await writeFile(
      join(source, "kimi.plugin.json"),
      JSON.stringify({ version: "0.1.0+local.abc.222222222222" }),
    );
    await writeFile(
      join(installed, "kimi.plugin.json"),
      JSON.stringify({ version: "0.1.0+local.abc.111111111111" }),
    );
    const registryPath = join(fixture.home, "installed.json");
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        plugins: [{ id: "synloq", root: installed, originalSource: source }],
      }),
    );
    await mkdir(dirname(paths.bindings), { recursive: true });
    await writeFile(
      paths.bindings,
      JSON.stringify({
        version: 1,
        project: PROJECT,
        projectRoot: fixture.root,
        pluginSourcePath: source,
        conversations: {},
      }),
    );

    const stale = await doctorCommand({
      projectRoot: fixture.root,
      clock: fixture.clock,
      pluginsRegistryPath: registryPath,
    });
    expect(stale.plugin?.stale).toBe(true);
    expect(stale.plugin?.installedVersion).toBe("0.1.0+local.abc.111111111111");

    await writeFile(
      join(installed, "kimi.plugin.json"),
      JSON.stringify({ version: "0.1.0+local.abc.222222222222" }),
    );
    const fresh = await doctorCommand({
      projectRoot: fixture.root,
      clock: fixture.clock,
      pluginsRegistryPath: registryPath,
    });
    expect(fresh.plugin?.stale).toBe(false);
  });

  it("omits the plugin section when the project has no plugin source", async () => {
    const result = await doctorCommand({ projectRoot: fixture.root, clock: fixture.clock });
    expect(result.plugin).toBeUndefined();
  });

  it("surfaces a watchdog finding when an idle session holds an old stored message (issue #11)", () => {
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "arch-wedged-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: true,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    fixture.sessions.heartbeat(PROJECT, "arch", "arch-wedged-session", "idle");
    fixture.messages.create(
      {
        project: PROJECT,
        from: "operator",
        to: "arch",
        text: secretMessageBody,
        expectsReply: false,
        idempotencyKey: "doctor-watchdog-1",
      },
      crypto.randomUUID(),
      "2026-11-09T22:00:00.000Z",
      crypto.randomUUID(),
    );

    const result = report();
    expect(result.watchdog).toHaveLength(1);
    expect(result.watchdog[0]).toMatchObject({
      agentId: "arch",
      kind: "stored-without-delivery",
    });
    expect(result.watchdog[0]!.detail).not.toContain(secretMessageBody);
  });

  it("reports storage, session negotiation, heartbeat, queue usage, and exact inactivity", async () => {
    const capabilities = {
      activeDelivery: false,
      stateReporting: true,
      clientIdempotency: true,
    };
    const registered = fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "arch-visible-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities,
      },
      false,
    );
    fixture.sessions.heartbeat(PROJECT, "arch", "arch-visible-session", "idle");
    fixture.messages.create(
      {
        project: PROJECT,
        from: "operator",
        to: "arch",
        text: secretMessageBody,
        expectsReply: false,
        idempotencyKey: "doctor-secret-1",
      },
      crypto.randomUUID(),
      "2026-11-10T00:00:00.000Z",
      crypto.randomUUID(),
    );

    const result = report();
    expect(result).toEqual({
      storage: { ok: true, path: fixture.databasePath },
      watchdog: [],
      participants: [
        {
          agentId: "cto",
          state: "unknown",
          adapterConnected: false,
          pendingCount: 0,
          pendingBytes: 0,
          inactiveReason: "session-not-registered",
        },
        {
          agentId: "arch",
          sessionId: "arch-visible-session",
          state: "idle",
          adapterConnected: true,
          protocolVersion: PROTOCOL_VERSION,
          capabilities,
          lastHeartbeatAt: registered.lastHeartbeatAt,
          pendingCount: 1,
          pendingBytes: Buffer.byteLength(secretMessageBody),
          inactiveReason: "active-delivery-unsupported",
        },
      ],
    });
  });

  it("reports an expired lease as disconnected while effective state is unknown", () => {
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "expired-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: true,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    fixture.advance(16_000);

    expect(report().participants[1]).toMatchObject({
      agentId: "arch",
      state: "unknown",
      adapterConnected: false,
      inactiveReason: "session-unknown",
    });
  });

  it("uses the lease boundary rather than raw closed state", () => {
    const registered = fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "closed-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: true,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    fixture.sessions.close(PROJECT, "arch", "closed-arch-session");

    expect(report().participants[1]).toMatchObject({
      state: "closed",
      adapterConnected: true,
      inactiveReason: "session-closed",
    });

    fixture.advance(Date.parse(registered.leaseExpiresAt) - fixture.clock.now());
    expect(report().participants[1]).toMatchObject({
      state: "unknown",
      adapterConnected: false,
      inactiveReason: "session-unknown",
    });
  });

  it("reports an unreadable lease timestamp as disconnected", () => {
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "invalid-lease-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: true,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    const database = new DatabaseSync(fixture.databasePath);
    database
      .prepare(
        "UPDATE sessions SET lease_expires_at = 'not-a-date' WHERE project = ? AND agent_id = ?",
      )
      .run(PROJECT, "arch");
    database.close();

    expect(report().participants[1]).toMatchObject({
      state: "unknown",
      adapterConnected: false,
      inactiveReason: "session-unknown",
    });
  });

  it("prioritizes applicable persisted pause gates over session reasons", () => {
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "paused-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: false,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    fixture.messages.pause(PROJECT, "participant", "arch", "2026-11-10T00:00:00.000Z");
    expect(report().participants[1]?.inactiveReason).toBe("delivery-paused:participant");

    fixture.messages.pause(PROJECT, "project", "", "2026-11-10T00:00:00.000Z");
    expect(report().participants[1]?.inactiveReason).toBe("delivery-paused:project");
  });

  it("reports a paused thread when it blocks the next pending delivery", () => {
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "thread-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          activeDelivery: true,
          stateReporting: true,
          clientIdempotency: true,
        },
      },
      false,
    );
    const threadId = crypto.randomUUID();
    fixture.messages.create(
      {
        project: PROJECT,
        from: "operator",
        to: "arch",
        text: "queued",
        expectsReply: false,
        idempotencyKey: "doctor-thread-1",
      },
      crypto.randomUUID(),
      "2026-11-10T00:00:00.000Z",
      threadId,
    );
    fixture.messages.pause(PROJECT, "thread", threadId, "2026-11-10T00:00:00.000Z");

    expect(report().participants[1]?.inactiveReason).toBe("delivery-paused:thread");
  });

  it("fails closed with an explicit storage diagnostic", async () => {
    const blockedHome = join(fixture.home, "not-a-directory");
    await writeFile(blockedHome, "blocks SQLite parent creation", "utf8");
    vi.stubEnv("SYNLOQ_HOME", blockedHome);

    const result = await doctorCommand({ projectRoot: fixture.root });

    expect(result.storage).toMatchObject({ ok: false });
    // Issue #68: the diagnostic carries the underlying SQLite errcode.
    expect(result.storage.error).toBe("failed to open or migrate SQLite storage [SQLITE_CANTOPEN]");
    expect(result.participants).toHaveLength(2);
    expect(result.participants[0]).toMatchObject({
      state: "unknown",
      adapterConnected: false,
      inactiveReason: "session-not-registered",
    });
  });

  it("treats a fresh install (no database yet) as a note, not a failure (#186)", async () => {
    // No store is ever opened here: this mirrors init before the first relay start.
    const root = await mkdtemp(join(tmpdir(), "synloq-doctor-fresh-"));
    const home = await mkdtemp(join(tmpdir(), "synloq-doctor-fresh-home-"));
    temporaryDirectories.push(root, home);
    await writeFile(join(root, "synloq.yaml"), manifest, "utf8");

    const fresh = await doctorCommand({ projectRoot: root, synloqHome: home, skipVersions: true });
    expect(fresh.storage.ok).toBe(true);
    expect(fresh.storage.error).toBeUndefined();
    expect(fresh.storage.note).toContain("not created yet");

    // After the first start created the database, the note is gone.
    const store = new SQLiteMessageStore((await projectPaths(root, home)).database);
    store.close();
    const started = await doctorCommand({
      projectRoot: root,
      synloqHome: home,
      skipVersions: true,
    });
    expect(started.storage.ok).toBe(true);
    expect(started.storage.note).toBeUndefined();
  });

  it("reports the resolved Synloq home as writable", async () => {
    const paths = await projectPaths(fixture.root);

    const result = await doctorCommand({ projectRoot: fixture.root, clock: fixture.clock });

    expect(result.home).toMatchObject({ path: paths.home, writable: true });
  });

  it("reports an unwritable Synloq home with a human-readable error", async () => {
    const blockedHome = join(fixture.home, "blocked-home");
    await writeFile(blockedHome, "blocks directory creation", "utf8");

    const result = await doctorCommand({
      projectRoot: fixture.root,
      synloqHome: blockedHome,
      clock: fixture.clock,
    });

    expect(result.home?.path).toBe(blockedHome);
    expect(result.home?.writable).toBe(false);
    expect(result.home?.error).toBeTruthy();
    expect(result.storage.ok).toBe(false);
  });

  it("never prints credentials or message bodies", async () => {
    const issuedToken = (await new CredentialStore(fixture.root).ensureOperatorCredential(PROJECT))
      .token;
    const capabilities = {
      activeDelivery: false,
      stateReporting: true,
      clientIdempotency: true,
    };
    fixture.sessions.register(
      {
        project: PROJECT,
        agentId: "arch",
        sessionId: "redacted-arch-session",
        protocolVersion: PROTOCOL_VERSION,
        capabilities,
      },
      false,
    );
    fixture.messages.create(
      {
        project: PROJECT,
        from: "operator",
        to: "arch",
        text: secretMessageBody,
        expectsReply: false,
        idempotencyKey: "doctor-redaction-1",
      },
      crypto.randomUUID(),
      "2026-11-10T00:00:00.000Z",
      crypto.randomUUID(),
    );

    const output = await captureDoctor();
    expect(output).toContain("active-delivery-unsupported");
    expect(output).not.toContain(secretToken);
    expect(output).not.toContain(secretMessageBody);
    expect(output).not.toContain(issuedToken);
  });
});
