# ADR-0006 (draft): File layout — system in `~/.synloq`, project in `<repo>/.synloq/`

Status: **Accepted** (2026-12-03, operator decision on the three open
questions via CTO `25c42e57`: manifest stays at repo root — yes; DB stays in
`~/.synloq/data` — yes; self-registration deferred past T0 with feature-detect
and loud fallback). No code. Refs: #193 (scoped plugin identity), #187
(multi-project flags), #112 (fs-locality), ADR-0003 (one relay per project),
ADR-0004 (role placement).

## Context

Current layout (0.2.5):

| What                                   | Where                                                               | Problem                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Generated Kimi plugin source           | `…/kimi-desktop/daimon-share/daimon/plugin-sources/personal/synloq` | Deep inside the **client's own directory**; client updates/reinstalls can wipe it; two projects collide (#193 production incident) |
| Manifest `synloq.yaml`                 | repo root (committed)                                               | OK                                                                                                                                 |
| Relay DB + WAL + serve.lock            | `~/.synloq/data/<key>.sqlite*`                                      | OK, but invisible to the operator                                                                                                  |
| Credentials / tokens                   | `~/.synloq/credentials/<key>*`                                      | OK, must stay out of repo                                                                                                          |
| Runtime (MCP configs, codex role dirs) | `~/.synloq/runtime/<key>/`                                          | Operator can't find them; "service friction"                                                                                       |
| Bindings                               | `~/.synloq/state/<key>.json`                                        | OK                                                                                                                                 |
| Ports                                  | fixed 4100 default                                                  | Second project must hand-pick a port                                                                                               |

The operator's vision: system files shared by all projects/hosts stay in
`~/.synloq`; everything project-specific lives in the project repository,
e.g. `<repo>/.synloq/`.

## Decision

### Target layout

```
~/.synloq/                          # system, shared, machine-local
├── credentials/<key>.json          # role/operator token hashes (0600)
├── credentials/<key>/              # token files, referenced by path
├── data/<key>.sqlite(+-wal/shm)    # relay DB + serve.lock + ledgers
├── runtime/<key>/                  # generated MCP configs, supervisor state
│   └── roles/<role>/               # codex-desktop per-role dirs (.codex/config.toml)
├── state/<key>.json                # session bindings
├── registry.json                   # NEW: key → { projectRoot, project, slug, port, createdAt, layoutVersion }
└── (audit logs beside data, as today)

<repo>/
├── synloq.yaml                     # manifest (committed) — UNCHANGED
├── synloq.local.yaml               # overlay (gitignored) — UNCHANGED
└── .synloq/                        # NEW: project artifacts (fully gitignored)
    ├── plugin/                     # generated Kimi plugin source (was: daimon/plugin-sources)
    ├── hosts/                      # host-specific generated configs that reference
    │   ├── claude/                 #   the project (claude mcp json, opencode entries)
    │   └── opencode/               #   (codex role dirs stay in ~/.synloq/runtime — see D2)
    └── init.json                   # init provenance: layoutVersion, plugin identity, port
```

### D1 — Boundary rule

**Committed configuration** lives at repo root (`synloq.yaml`) — unchanged,
discoverable, reviewable. **Generated machine-local artifacts** live in
`<repo>/.synloq/` — visible to the operator, owned by init, fully gitignored.
**Secrets and hot state** never leave `~/.synloq`.

Rationale: the right boundary is _committed vs generated vs secret_, not
"everything project-ish in one dir". Keeping the manifest at root preserves
every existing doc link, AGENTS.md instruction and user habit.

### D2 — Relay DB, locks, ledgers: stay in `~/.synloq/data`

Decision: DB **does not move** into the repo. Justification:

1. **fs-locality (#112):** SQLite+WAL is unsafe on network/synced filesystems.
   Repos live in OneDrive/Dropbox/git-worktree setups; `~/.synloq` is
   guaranteed machine-local. The #112 work explicitly hardened DB placement.
2. **Hard-rule defense in depth:** "never commit SQLite" is easier to enforce
   when the DB is physically outside any repository — a gitignore mistake
   cannot leak it.
3. **Multi-machine:** two clones of the same repo are already documented as
   independent stands ("two clones never see each other"). DB-per-machine in
   home matches that semantics; a gitignored DB in the repo would _look_ shared
   while being machine-local — a lie by location.
4. Crash recovery (#141 serve.lock) and nudge ledgers follow the DB.

### D3 — Plugin source moves to `<repo>/.synloq/plugin`

1. init renders the plugin into the project (gitignored), not into daimon
   internals. The client's directory is no longer mutated by generation.
2. init **self-registers** via `kimi-daimon kimi-plugin register-personal
<repo>/.synloq/plugin` (official CLI, confirmed 2026-11-29), **gated by
   invariant H0**: only for `host: kimi-work` roles and only when a Kimi
   client/bundle is detected; otherwise the step is skipped silently.
   Detection: locate CLI (`kimi-daimon` on PATH / known install paths); if
   absent or the client is older, fall back to the current "Install/Update"
   instruction — degrade loudly, never silently.
3. Plugin identity: project-scoped per #193 (`synloq-<slug>`, slug from
   manifest project name). First project on a machine keeps the plain
   `synloq` identity (per #193 decision) — **single-project UX unchanged**.
4. The #193 ownership guard is extended: `originalSource` now points into the
   repo; a registration serving another project is refused as today.

### D4 — Ports: registry-allocated, stable per project

`~/.synloq/registry.json` (0600) becomes the machine's project registry:
`{ key, projectRoot, project, slug, port, createdAt, layoutVersion }`.
init allocates the first free port from 4100 upward, records it, and writes it
into generated configs. Port is stable across re-inits (read from registry,
not re-derived). doctor lists all projects on the machine from the registry.
No port ever goes into committed files — generated configs reference it, and
they are gitignored.

### D5 — Host configs

- **claude / opencode / generic:** generated JSON references project-local
  paths → `<repo>/.synloq/hosts/<host>/`.
- **codex-desktop:** per-role directories (`.codex/config.toml`) **stay** in
  `~/.synloq/runtime/<key>/roles/<role>/`. Justification: they are working
  directories the role agent runs in (not configuration a user edits);
  ADR-0004 made them runtime-owned; moving them into the repo invites
  accidental commits of transcripts/state. The path is already surfaced by
  init output and doctor.
- All generated host configs remain token-free (tokens referenced by path in
  `~/.synloq/credentials`, unchanged hard rule).

### D6 — Operator invariants H0 and H1 (binding)

- **H0 — host-conditionality, fail-soft.** Auto-registration via `kimi-daimon`
  applies ONLY when (a) the project has roles with `host: kimi-work` AND
  (b) a Kimi client/bundle is detected on the machine. Everywhere else
  (Codex-only, Claude-only, OpenCode-only, headless server) init must not
  require Kimi at all — no binary, no client, no directories. Absence of Kimi
  = silent skip, not an error. Rationale: Synloq is a cross-host layer; Kimi
  Work is one host, not a dependency. Plugin generation and registration are
  strictly per-host; other hosts are never touched.
- **H1 — chat identity.** A provisioned chat must identify itself BEFORE the
  first interaction; the operator never guesses which chat is which (observed
  pain: Verdicta role chats were indistinguishable until the first ping,
  2026-11-29). Adopted combination — the four directions are complementary,
  not exclusive: (1) init posts a system "calling card" first message where
  the host allows (Kimi via local-control): role, project, channel
  `synloq-<slug>-<role>`, team roster; (2) chat title carries project + role,
  not just role; (3) manual-open hosts (Codex trust dialog, Claude) get an
  explicit identity first line in the generated role instructions (canonical
  answer to "who are you?"); (4) `synloq status`/`doctor` prints the
  chat ↔ role ↔ project mapping table for operator verification —
  the machine-checkable fallback everywhere.

## Migration (0.2.5 → new layout)

Forward-only, in `synloq init` (reconciler pattern, same as today):

1. **Detect legacy layout** (registry absent + plugin source under daimon
   `plugin-sources/personal/synloq`).
2. **Move** (not copy) the plugin source to `<repo>/.synloq/plugin`; if the
   target exists and is identical, skip. Update the client registration's
   `originalSource` **in place** via `register-personal` — same plugin
   identity, so chat bindings survive. If the client registry cannot be
   updated programmatically, instruct the operator with the exact
   Install/Update step (chats rebind by identity, not by path — verify in
   acceptance; if binding proves path-dependent, migration must NOT rewrite
   and instead keeps the old path as a supported legacy mode).
3. **Populate** `registry.json` from existing `~/.synloq/{data,credentials,
runtime,state}` keys; scan canonical project roots where possible; mark
   `layoutVersion: 2`. Data, credentials, runtime, bindings **do not move**.
4. **#187 flags stay supported** (`--plugin-source`, `--synloq-home`) as
   overrides; defaults change, flags don't break.
5. Old daimon plugin-source dir is removed only after the new registration
   verifies (list/health check), else kept with a warning.

## Risks

- **Client CLI drift:** `kimi-daimon` CLI surface may change → self-register
  must feature-detect and fall back to manual instruction (same UX as today).
- **Path-dependent chat binding** (unknown): if the Kimi client binds chats to
  the plugin _source path_ rather than identity, moving the source breaks
  chats → acceptance test first; fallback = legacy mode (see M2).
- **Synced repos:** `<repo>/.synloq/` gitignored mitigates; doctor should warn
  when projectRoot is under a known sync root (OneDrive/Dropbox) that plugin
  generation is machine-local anyway.
- **Registry corruption:** `registry.json` is new shared mutable state →
  atomic writes (existing writeJsonAtomic), doctor --repair rebuilds from
  `<key>` directories.
- **Multi-project first-project identity:** keeping plain `synloq` for the
  first project while seconds get `synloq-<slug>` is an asymmetry; acceptable
  per #193 decision, but the registry must record which is which.

## Operator decisions on the open questions (2026-12-03)

1. Manifest stays at repo root (D1) — **confirmed: root**.
2. DB-stays-home (D2) — **confirmed: `~/.synloq/data`**.
3. Self-registration (D3.2) — **deferred past T0**, with feature-detect and
   loud fallback; not in the next release. Implementation is assigned
   separately.

## Amendment 2026-12-03 (developer review, accepted)

- **H1.1 calling card is best-effort fail-soft** (same shape as H0). The
  local-control surface that lets init post the system calling-card message
  is only visible to process descendants of the Kimi Work client; an external
  `synloq init` run must not fail when it cannot post the card. Posting is
  attempted when possible and skipped silently otherwise. **H1.4 (the
  chat ↔ role ↔ project mapping in `synloq status`/`doctor`) is the mandatory
  fallback** and is always required.
- **init MUST write `.synloq/` to the project's `.gitignore`** (or
  `.git/info/exclude`) on first generation, idempotently. Without this the
  "fully gitignored" property of `<repo>/.synloq/` is declarative only; the
  guard is part of generation, not documentation.
