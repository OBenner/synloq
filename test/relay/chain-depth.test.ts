import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CredentialStore } from "../../src/config/credentials.js";
import type { Participant } from "../../src/domain/message.js";
import { SynloqError } from "../../src/domain/errors.js";
import { ProtectionPolicy } from "../../src/relay/protection.js";
import { RelayService } from "../../src/relay/relay-service.js";
import { SQLiteMessageStore } from "../../src/storage/message-store.js";
import { SessionStore } from "../../src/storage/session-store.js";

/**
 * Issue #211: relay-enforced thread-depth cap + visible stop. The loop is a
 * mutual review A ↔ B (each reply extends the parent's depth). Past the cap
 * the send is rejected with a typed error AND a stored service BLOCKED in the
 * same thread — never a silent "reviewer went quiet".
 */

const PROJECT = "verdicta";
const participants: Participant[] = [
  { project: PROJECT, agentId: "cto", title: "CTO", role: "Architecture" },
  { project: PROJECT, agentId: "arch", title: "Architect", role: "Review" },
];

let root: string;
let home: string;
let messages: SQLiteMessageStore;
let sessions: SessionStore;
let relay: RelayService;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "synloq-hop-project-"));
  home = await mkdtemp(join(tmpdir(), "synloq-hop-home-"));
  vi.stubEnv("SYNLOQ_HOME", home);
  const database = join(root, "synloq.sqlite");
  messages = new SQLiteMessageStore(database);
  sessions = new SessionStore(database);
  const protection = new ProtectionPolicy(messages);
  relay = new RelayService(
    participants,
    messages,
    sessions,
    protection,
    undefined,
    undefined,
    undefined,
    undefined,
    4, // test cap: the loop dies quickly without dozens of messages
  );
});

afterEach(async () => {
  sessions.close();
  messages.close();
  await Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(home, { recursive: true, force: true }),
  ]);
  vi.unstubAllEnvs();
});

function identity(agentId: string) {
  return { project: PROJECT, agentId, operator: false } as const;
}

describe("relay-enforced hop limit (#211)", () => {
  it("mutual-review loop dies at the cap with a visible service BLOCKED in the thread", async () => {
    const root1 = await relay.send(identity("cto"), {
      to: "arch",
      text: "TASK: review round 1",
      expectsReply: true,
      idempotencyKey: "hop-root-1",
    });
    expect(messages.chainDepthOf(root1.id, PROJECT)).toBe(1);

    const r2 = await relay.reply(identity("arch"), {
      inReplyTo: root1.id,
      text: "RESULT round 1",
      expectsReply: false,
      idempotencyKey: "hop-r2",
    });
    expect(messages.chainDepthOf(r2.id, PROJECT)).toBe(2);

    const r3 = await relay.reply(identity("cto"), {
      inReplyTo: r2.id,
      text: "TASK: review round 2",
      expectsReply: true,
      idempotencyKey: "hop-r3",
    });
    expect(messages.chainDepthOf(r3.id, PROJECT)).toBe(3);

    // Arrival exactly at the cap is still delivered normally.
    const r4 = await relay.reply(identity("arch"), {
      inReplyTo: r3.id,
      text: "RESULT round 2",
      expectsReply: false,
      idempotencyKey: "hop-r4",
    });
    expect(messages.chainDepthOf(r4.id, PROJECT)).toBe(4);

    // The next hop would exceed the cap: typed error at the boundary…
    const failure = await relay
      .reply(identity("cto"), {
        inReplyTo: r4.id,
        text: "TASK: one loop too far",
        expectsReply: true,
        idempotencyKey: "hop-r5",
      })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SynloqError);
    expect((failure as SynloqError).code).toBe("THREAD_DEPTH_EXCEEDED");

    // …the original message is NOT stored…
    const ctoInbox = messages.listInbox(PROJECT, "cto", undefined, 20);
    expect(ctoInbox.messages.some((m) => m.text === "TASK: one loop too far")).toBe(false);

    // …but a visible service BLOCKED is, in the same thread, from the relay,
    // addressed to the would-be sender, referencing the trigger.
    const stop = ctoInbox.messages.find((m) => m.from === "relay");
    expect(stop).toBeDefined();
    expect(stop!.text).toContain("BLOCKED thread_depth_exceeded");
    expect(stop!.inReplyTo).toBe(r4.id);
    expect(stop!.expectsReply).toBe(false);
    // The stop consumes no hop: it keeps the trigger's depth, not +1.
    expect(messages.chainDepthOf(stop!.id, PROJECT)).toBe(4);

    // A fresh thread works after the stop.
    const fresh = await relay.send(identity("cto"), {
      to: "arch",
      text: "TASK: fresh thread after the stop",
      expectsReply: true,
      idempotencyKey: "hop-fresh-1",
    });
    expect(messages.chainDepthOf(fresh.id, PROJECT)).toBe(1);
  });
});
