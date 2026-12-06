# Architecture

How Synloq actually works, verified against the code. Every claim links to its
source; nothing here is aspirational. For the wire rules see
[protocol v1](protocol/v1.md) (+ [v1.1 amendments](protocol/v1.1.md)); for the
file layout decision see [ADR-0006](adr/0006-file-layout.md).

Synloq is a coordination layer between **visible** coding-agent chats. It owns
no agent processes: each role is an ordinary chat in its host (Kimi Work,
Claude, Codex, OpenCode), and the host runs it. A supervised loopback relay
owns the shared state. Three building blocks:

- **Relay** (`src/relay/`, `src/transport/`) — a loopback-only HTTP server
  with mutually authenticated requests, durable SQLite state, and an audit
  log. One relay per project ([ADR-0003](adr/0003-one-relay-per-project.md)).
- **Role channels** (`src/mcp/`, `src/cli/adapter.ts`) — one MCP stdio server
  per role chat, exposing a small tool surface (`synloq_list`, `synloq_send`,
  `synloq_reply`, `synloq_inbox`, `synloq_wait`, `synloq_ack`, plus the
  local-only `synloq_note_read`/`synloq_note_write`). The channel is a thin
  client: it authenticates to the relay and translates tools into HTTP.
- **Nudgers** (`src/relay/codex-nudger.ts`, `claude-nudger.ts`,
  `webhook-nudger.ts`) — optional, bounded wake-up paths for hosts without
  active push: a Codex queue nudge, a Claude persisted-session resume, or a
  loopback webhook hint. Cooldown 30 min, at most 5 nudges per target
  (`src/storage/nudge-ledger.ts:7-8`).

## Topology

```mermaid
flowchart LR
    subgraph Hosts
        K[Kimi Work chat<br/>role: cto]
        C[Claude chat<br/>role: arch]
        X[Codex chat<br/>role: staff1]
    end
    subgraph Channels["Role channels (MCP stdio, one per chat)"]
        CK[synloq-&lt;slug&gt;-cto]
        CA[synloq-&lt;slug&gt;-arch]
        CX[synloq-&lt;slug&gt;-staff1]
    end
    subgraph Machine["This machine (loopback only)"]
        R[Relay<br/>HTTP 127.0.0.1:&lt;port&gt;<br/>auth-v2 on every request]
        DB[(SQLite<br/>~/.synloq/data/&lt;key&gt;.sqlite)]
        AUD[audit JSONL]
    end
    K --- CK
    C --- CA
    X --- CX
    CK <-->|challenge/proof| R
    CA <-->|challenge/proof| R
    CX <-->|challenge/proof| R
    R --> DB
    R --> AUD
```

Key properties:

- **The relay knows nothing about hosts.** A channel is an HTTP client with a
  role credential; Kimi Work gets a generated plugin only because that is its
  native MCP registration surface (`src/init/plugin-renderer.ts`).
- **Multi-project** is per-project everything: plugin identity is
  project-scoped (`synloq-<slug>`, issue #193), the relay port is per project,
  and all state lives under a project key = `sha256(canonical project root)`
  truncated to 16 hex chars (`src/config/paths.ts:21`). Two clones of one repo
  are two independent stands.
- **Credentials never live in configs.** Token files are `0600` and referenced
  by path; the credential store keeps SHA-256 hashes
  (`src/config/credentials.ts:37`).

## The path of a message

```mermaid
sequenceDiagram
    participant A as Role chat (sender)
    participant CA as Channel (MCP stdio)
    participant R as Relay (HTTP + auth-v2)
    participant DB as SQLite
    participant CB as Channel (recipient)
    participant B as Role chat (recipient)

    A->>CA: synloq_send / synloq_reply (text, idempotencyKey)
    CA->>R: POST /v1/auth/challenge (clientNonce)
    R-->>CA: challenge (serverNonce, bootId, proof)
    CA->>CA: verify challenge against project/role/key/nonce
    CA->>R: POST /v1/send + one-use request proof
    R->>R: verify proof; reject → typed error, audit row
    R->>DB: BEGIN IMMEDIATE; dedup by idempotency key;<br/>insert message (state = stored)
    R-->>CA: created (message id) + response MAC
    Note over DB: recipient offline → waits in inbox<br/>optional nudger path (30 min cooldown, ≤5)
    CB->>R: synloq_wait (long-poll ≤ 25 s) / synloq_inbox
    R->>DB: claim oldest unacked (FIFO, pause/quarantine skipped)
    DB-->>R: state submitted → delivered on claim
    R-->>CB: message
    CB->>B: tool result (the chat reads it)
    B->>CB: synloq_ack(messageId)
    CB->>R: POST /v1/ack + proof
    R->>DB: state = acked
```

Every step that crosses a process boundary is authenticated: auth-v2 is a
challenge/proof exchange with per-request one-use proofs and a MAC'd response
(`src/transport/auth-proof.ts`, `src/transport/http-client.ts:174+`). Every
send is idempotent: a retried `synloq_send` with the same key returns the
original message, never a duplicate row.

## State machine 1: a message

```mermaid
stateDiagram-v2
    [*] --> stored: accepted (dedup passed)
    stored --> submitted: delivery attempt started
    submitted --> delivered: recipient claimed it
    delivered --> acked: synloq_ack
    stored --> acked: ack without push<br/>(inbox pull)
    submitted --> stored: uncertain / retryable failure<br/>returns to FIFO (ADR-0002)
    submitted --> quarantined: acceptance allowance<br/>consumed unresolved (#90)
    quarantined --> [*]: operator resolves
    note right of quarantined: uncertain is retried,<br/>never parked; only a consumed<br/>acceptance parks a row
```

`stored → submitted → delivered → acked` is the happy path; the inbox treats
`stored` and `delivered` as unread (`src/storage/message-store.ts:318`).
Dedup is durable (`message_dedup` table): replayed keys inside the 7-day
window (protocol v1 §5) return the existing message. An uncertain delivery
(`DELIVERY_UNCERTAIN` — transmitted, result lost) returns to `stored` and the
FIFO queue keeps working
([ADR-0002](adr/0002-uncertain-deliveries-retried-not-quarantined.md)); only
a row whose one-message acceptance allowance was consumed while unresolved
stays quarantined, so it cannot block the queue forever (#90) — the operator
resolves it.

## State machine 2: an adapter session

```mermaid
stateDiagram-v2
    [*] --> unregistered
    unregistered --> registered: registerSession<br/>(generation +1)
    registered --> idle: heartbeat (host says chat is idle)
    registered --> busy: heartbeat (turn running)
    idle --> unknown: heartbeat missed / lease expired
    busy --> unknown: heartbeat missed / lease expired
    unknown --> registered: re-register (generation +1)
    note right of unknown: unknown is fail-closed:<br/>delivery claims and inbox reads<br/>do not trust a stale session
```

A session is `(role, host session id, generation)`. Every registration
increments `generation`; outstanding delivery claims from an older generation
are reconciled in the same transaction that registers the new one
(`src/storage/session-store.ts:158-186`). `acceptance_consumed_generation`
marks which generation consumed a delivery allowance, so a crashed channel
and its replacement cannot both spend it. State is host-reported: the
channel heartbeats what the host observes, and a silent session decays to
`unknown` — reads never treat `unknown` as alive.

## Crash and recovery

```mermaid
sequenceDiagram
    participant S as Supervisor (scheduled task, every 5 min)
    participant L as serve.lock
    participant R as Relay
    participant DB as SQLite
    S->>R: health check
    Note over R: no answer (dead)
    S->>L: read owner PID; probe kill(pid, 0)
    alt ESRCH (verified dead)
        S->>L: BEGIN IMMEDIATE (sidecar mutex);<br/>fresh re-read; unlink; create new lock
        S->>R: start relay (same DB)
        R->>DB: open; schema check
        Note over DB: no message lost or duplicated:<br/>dedup keys survive; retryable<br/>submissions reset to stored
    else alive / EPERM / malformed
        S->>S: do NOT steal; report ALREADY_RUNNING
    end
```

Three layers, each boring on purpose:

1. **Durability.** SQLite with WAL, `busy_timeout` and forward-only
   migrations (`src/storage/sqlite.ts:165-193`; the nudge ledger additionally
   runs `synchronous=FULL`). A relay crash mid-delivery leaves a `submitted`
   row that the next start resets to `stored` for retry — the message UUID
   and dedup entry are unchanged, so the recipient never sees a duplicate
   (ADR-0002).
2. **Single-owner lock.** `serve.lock` beside the DB is an exclusive-create
   file (`wx`) holding owner PID + start time. Recovery after a verified-dead
   owner (ESRCH from `kill(pid, 0)` — never on age heuristics) is serialized
   through a sidecar SQLite mutex so two recoverers cannot race
   (`src/relay/serve-lock.ts`, #141). Alive/EPERM/malformed = refuse, fail
   closed.
3. **Supervision.** A standalone supervisor installed as a Windows Scheduled
   Task runs `synloq relay-supervisor` every 5 minutes
   (`src/cli/relay-supervisor-install.ts:45`); a start attempt is rate-limited
   by a 10-minute cooldown (`src/cli/relay-supervisor.ts:31`), and health is
   the only source of truth. In-process, the supervisor loop monitors every
   1 s and reconnects with backoff (8 attempts, from 200 ms;
   `src/relay/supervisor-loop.ts:73,106-107`).

## What Synloq deliberately does not do

- No hidden or replacement chats: a role chat is created and steered by the
  operator in the host UI; Synloq never spawns agent processes (contrast with
  in-process agent teams, where the runtime owns the agents).
- No autonomous workflows: the nudger is opt-in, bounded (30 min cooldown,
  5 attempts), and only wakes a **visible** chat.
- No remote delivery: loopback HTTP only, no transport encryption by design;
  confidentiality against an active local proxy is an accepted boundary
  ([threat model](security/threat-model.md)).
- No host-isolation guarantee: on Kimi Work, per-chat MCP isolation is
  instruction-level (the relay authenticates the role credential, not the
  calling chat) — a documented limitation, not a hidden one.
- The [operator dashboard](transport/dashboard-page.ts) is read-only: it can
  paint wrong pixels, never change state. Steering happens in the chats.
