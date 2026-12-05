import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createServer, request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/config/credentials.js";
import type { Participant } from "../../src/domain/message.js";
import { SynloqError } from "../../src/domain/errors.js";
import { Dispatcher } from "../../src/relay/dispatcher.js";
import { ProtectionPolicy } from "../../src/relay/protection.js";
import { RelayService } from "../../src/relay/relay-service.js";
import { SQLiteMessageStore } from "../../src/storage/message-store.js";
import { NotesStore } from "../../src/storage/notes-store.js";
import { openDatabase } from "../../src/storage/sqlite.js";
import { SessionStore } from "../../src/storage/session-store.js";
import { RelayHttpClient } from "../../src/transport/http-client.js";
import { RelayHttpServer } from "../../src/transport/http-server.js";

/**
 * Issue #208 (reported by independent tester SunCly on v0.2.6): a transport
 * failure AFTER the mutating request was submitted (lost HTTP response) must
 * surface DELIVERY_UNCERTAIN with an idempotent-retry hint — not the same
 * STORAGE_FAILURE "relay unreachable" as a dead relay on the auth challenge.
 */

const PROJECT = "verdicta";
const participants: Participant[] = [
  { project: PROJECT, agentId: "cto", title: "CTO", role: "Architecture" },
  { project: PROJECT, agentId: "arch", title: "Architect", role: "Review" },
];

interface Fixture {
  baseUrl: string;
  server: RelayHttpServer;
  messages: SQLiteMessageStore;
  sessions: SessionStore;
  notesDb: { close(): void };
  cto: RelayHttpClient;
  operator: RelayHttpClient;
  root: string;
  home: string;
  proxies: Server[];
}

let fixture: Fixture;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "synloq-du-project-"));
  const home = await mkdtemp(join(tmpdir(), "synloq-du-home-"));
  vi.stubEnv("SYNLOQ_HOME", home);
  const credentials = new CredentialStore(root);
  const ctoToken = await credentials.issue(PROJECT, "cto");
  await credentials.issue(PROJECT, "arch");
  const operatorToken = (await credentials.ensureOperatorCredential(PROJECT)).token;
  const database = join(root, "synloq.sqlite");
  const messages = new SQLiteMessageStore(database);
  const sessions = new SessionStore(database);
  const protection = new ProtectionPolicy(messages);
  const relay = new RelayService(participants, messages, sessions, protection);
  const dispatcher = new Dispatcher(messages, sessions, new Map());
  const notesDb = openDatabase(database);
  const server = new RelayHttpServer({
    project: PROJECT,
    relay,
    credentials,
    sessions,
    dispatcher,
    messages,
    protection,
    notes: new NotesStore(notesDb),
  });
  const baseUrl = await server.listen("127.0.0.1", 0);
  fixture = {
    baseUrl,
    server,
    messages,
    sessions,
    cto: new RelayHttpClient(baseUrl, () => ctoToken, { project: PROJECT, agentId: "cto" }),
    operator: new RelayHttpClient(baseUrl, () => operatorToken, {
      project: PROJECT,
      agentId: "operator",
    }),
    notesDb,
    root,
    home,
    proxies: [],
  };
});

afterEach(async () => {
  for (const proxy of fixture.proxies) {
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
  await fixture.server.close();
  fixture.sessions.close();
  fixture.messages.close();
  fixture.notesDb.close();
  await Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(fixture.home, { recursive: true, force: true }),
  ]);
  vi.unstubAllEnvs();
});

function clientTo(url: string, token: string): RelayHttpClient {
  return new RelayHttpClient(url, () => token, { project: PROJECT, agentId: "cto" });
}

/**
 * SunCly's scenario: the proxy forwards everything to the real relay, but for
 * POST /v1/messages it destroys the client socket without forwarding the
 * relay's response — the relay commits, the client sees a cut connection.
 */
async function startResponseCuttingProxy(
  targetUrl: string,
  cutPath = "/v1/messages",
): Promise<string> {
  const target = new URL(targetUrl);
  const proxy = createServer((clientReq, clientRes) => {
    const upstream = request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: clientReq.url,
        method: clientReq.method,
        headers: clientReq.headers,
      },
      (upstreamRes) => {
        if (clientReq.url === cutPath) {
          // The relay committed and responded; the client socket dies before
          // a single response byte reaches it (SunCly's scenario).
          upstreamRes.resume();
          clientRes.socket?.destroy();
          return;
        }
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      },
    );
    upstream.on("error", () => clientRes.socket?.destroy());
    clientReq.pipe(upstream);
  });
  fixture.proxies.push(proxy);
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (address === null || typeof address === "string") throw new Error("no proxy address");
  return `http://127.0.0.1:${address.port}`;
}

describe("delivery uncertainty after a lost response (#208)", () => {
  it("SunCly regression: committed send + lost response → DELIVERY_UNCERTAIN, retry dedups", async () => {
    const proxyUrl = await startResponseCuttingProxy(fixture.baseUrl);
    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const proxied = clientTo(proxyUrl, token);
    const payload = {
      to: "arch",
      text: "QUESTION: survive a lost response",
      expectsReply: false,
      idempotencyKey: "suncly-208-regression-1",
    };

    const failure = await proxied.send(payload).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("DELIVERY_UNCERTAIN");
    expect((failure as SynloqError).message).toContain("same idempotency");
    expect((failure as SynloqError).message).not.toContain("unreachable");

    // The retry talks to the relay directly: dedup returns the original id.
    const retried = await fixture.cto.send(payload);
    const rows = fixture.messages.listInbox(PROJECT, "arch", undefined, 10);
    expect(rows.messages).toHaveLength(1);
    expect(rows.messages[0]!.id).toBe(retried.message.id);
  });

  it("stage 1 (auth challenge) transport failure stays STORAGE_FAILURE — never submitted", async () => {
    // Nothing listens on the port: the challenge itself cannot complete.
    const dead = clientTo("http://127.0.0.1:1", "any-token");
    const failure = await dead
      .send({ to: "arch", text: "x", expectsReply: false, idempotencyKey: "du-stage1-1" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("STORAGE_FAILURE");
    expect((failure as SynloqError).message).toContain("not submitted");
    expect((failure as SynloqError).message).toContain("safe to retry");
  });

  it("read-only GET keeps the unchanged STORAGE_FAILURE on transport failure", async () => {
    const dead = clientTo("http://127.0.0.1:1", "any-token");
    const failure = await dead.inbox({ limit: 1 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("STORAGE_FAILURE");
    expect((failure as SynloqError).message).toContain("unreachable");
  });

  it("an unverifiable response proof on a mutating call is DELIVERY_UNCERTAIN", async () => {
    // Proxy passes everything but corrupts the response proof header.
    const target = new URL(fixture.baseUrl);
    const proxy = createServer((clientReq, clientRes) => {
      const upstream = request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: clientReq.url,
          method: clientReq.method,
          headers: { ...clientReq.headers, host: target.host },
        },
        (upstreamRes) => {
          const headers = { ...upstreamRes.headers, "x-synloq-proof": "corrupted" };
          clientRes.writeHead(upstreamRes.statusCode ?? 502, headers);
          upstreamRes.pipe(clientRes);
        },
      );
      upstream.on("error", () => clientRes.socket?.destroy());
      clientReq.pipe(upstream);
    });
    fixture.proxies.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (address === null || typeof address === "string") throw new Error("no proxy address");

    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const proxied = clientTo(`http://127.0.0.1:${address.port}`, token);
    const failure = await proxied
      .send({ to: "arch", text: "x", expectsReply: false, idempotencyKey: "du-proof-1" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("DELIVERY_UNCERTAIN");
  });

  it("mutations without an idempotency key get the verify-state hint, no dedup promise", async () => {
    // staff1 review (RETRY_HINT_UNSAFE): replaceSession repeated bumps the
    // generation — the same-key dedup hint is valid for send/reply only.
    const proxyUrl = await startResponseCuttingProxy(fixture.baseUrl, "/v1/operator/pause");
    const token = (await new CredentialStore(fixture.root).ensureOperatorCredential(PROJECT)).token;
    const proxied = new RelayHttpClient(proxyUrl, () => token, {
      project: PROJECT,
      agentId: "operator",
    });

    const failure = await proxied
      .pause({ scope: "project", scopeId: "" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("DELIVERY_UNCERTAIN");
    expect((failure as SynloqError).message).toContain("Verify the current state");
    expect((failure as SynloqError).message).toContain("no automatic deduplication");
    expect((failure as SynloqError).message).not.toContain("same idempotency");
  });

  it("auth challenge timeout on a mutating call is STORAGE_FAILURE not-submitted", async () => {
    // staff1 review: a raw TimeoutError (code 23) escaped here before the fix.
    const hanging = createServer(() => {
      // Never responds: the challenge times out.
    });
    fixture.proxies.push(hanging);
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const address = hanging.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const client = clientTo(`http://127.0.0.1:${address.port}`, token);

    const failure = await client
      .registerSession(
        {
          sessionId: "session-1",
          protocolVersion: 1,
          capabilities: {
            activeDelivery: true,
            stateReporting: true,
            clientIdempotency: true,
          },
        },
        150,
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("STORAGE_FAILURE");
    expect((failure as SynloqError).message).toContain("not submitted");
  });

  it("auth challenge timeout on a read-only GET keeps the raw TimeoutError", async () => {
    const hanging = createServer(() => {});
    fixture.proxies.push(hanging);
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    const address = hanging.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const client = clientTo(`http://127.0.0.1:${address.port}`, token);

    const failure = await client.listParticipants(150).catch((error: unknown) => error);
    expect((failure as Error).name).toBe("TimeoutError");
  });

  it("challenge body stall (200 + partial JSON) maps to not-submitted for mutations", async () => {
    // staff1 review round 3: the challenge reply starts (200, `{`,
    // Content-Length 512) and stalls — the body read times out and must be
    // classified as stage-1 not-submitted, not the generic "unavailable".
    const stall = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 512 });
      res.write("{");
      // Never finishes the body.
    });
    fixture.proxies.push(stall);
    await new Promise<void>((resolve) => stall.listen(0, "127.0.0.1", resolve));
    const address = stall.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const client = clientTo(`http://127.0.0.1:${address.port}`, token);

    const failure = await client
      .registerSession(
        {
          sessionId: "session-1",
          protocolVersion: 1,
          capabilities: {
            activeDelivery: true,
            stateReporting: true,
            clientIdempotency: true,
          },
        },
        350,
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("STORAGE_FAILURE");
    expect((failure as SynloqError).message).toContain("not submitted");

    // Read-only GET keeps the raw timeout error.
    const getFailure = await client.listParticipants(350).catch((error: unknown) => error);
    expect((getFailure as Error).name).toBe("TimeoutError");
  });

  it("noteWrite uncertainty points at synloq_note_read with the same key", async () => {
    // Operator request via staff1: the generic status/inbox hint cannot show
    // whether a note landed — only note_read of the same key can.
    const proxyUrl = await startResponseCuttingProxy(fixture.baseUrl, "/v1/notes");
    const token = await new CredentialStore(fixture.root).issue(PROJECT, "cto");
    const proxied = clientTo(proxyUrl, token);

    const failure = await proxied
      .noteWrite("handoff", "remember this")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("DELIVERY_UNCERTAIN");
    expect((failure as SynloqError).message).toContain("synloq_note_read");
    expect((failure as SynloqError).message).toContain("same key");
    expect((failure as SynloqError).message).not.toContain("same idempotency");
  });
});
