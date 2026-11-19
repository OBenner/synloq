# Adapter feasibility: Zed, ZCode, and DeepSeek

Date: 2026-11-19. Author: Staff Developer 1.
Scope: [#162](https://github.com/OBenner/synloq/issues/162) and [#163](https://github.com/OBenner/synloq/issues/163). Based on public contracts and Synloq's existing client evidence. No new live client runs were performed for this note.

## Decision

| Surface                                  | Next step                                                                       | Active delivery                                                                           |
| ---------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Zed Agent in the editor                  | Try generic stdio MCP in two separately configured, operator-opened workspaces  | Defer pending a documented and tested route into the original visible thread              |
| Zed with an ACP external agent           | Consider only for a specific agent if the native Zed pilot misses a requirement | Verify the end-to-end capabilities of that agent and Zed together before making any claim |
| Z.ai ZCode                               | Continue its existing manual UI runbook if this is the requested product        | The repository's session-API attempt is blocked and the manual UI path is unverified      |
| DeepSeek through OpenCode or Claude Code | Reuse the existing host integration and validate with the chosen provider/model | Inherits only what passes acceptance in that exact host/provider combination              |
| DeepSeek Harness (`dsh`)                 | Use the official MCP client plugin for a manual Web UI inbox pilot              | Defer pending stable session ownership, lifecycle and admission guarantees                |
| Bare DeepSeek API                        | Feed an existing tool-capable host                                              | No host adapter surface                                                                   |

Prioritize the generic MCP pilots and reuse existing adapters. Neither issue needs a new adapter to test the inbox path.

## #162: Zed and ZCode are separate hosts

### Zed editor

Zed exposes visible threads through its native Agent Panel, external agents over Agent Client Protocol (ACP), and agents in terminal threads. The native panel mounts MCP servers from `context_servers`. External agents may receive MCP servers through ACP or use their own configuration. Terminal clients own their MCP configuration. Native profiles select enabled MCP servers, and switching profiles changes what tools are offered. Profile selection controls tool exposure and does not prove the origin of a relay call. [Agent surfaces](https://zed.dev/docs/ai/agents), [MCP](https://zed.dev/docs/ai/mcp), [Agent profiles](https://zed.dev/docs/ai/agent-profiles).

The smallest native pilot uses the existing `init --host generic` output and its MCP stdio command. Each role uses a separate workspace configuration with only its own server. Keep team-role channels out of global settings. Open one visible thread per role and verify that each actually advertises only the expected Synloq namespace, including after reopening a workspace or changing profiles. This tests exposure for those configurations. Synloq's relay authenticates the role credential, while Zed's profile settings do not give the relay a caller-thread identity. [Synloq host capabilities](../../src/config/hosts.ts), [Relay binding audit](../security/2026-11-16-relay-binding-audit.md).

If an external agent is required, Zed supports registry agents and custom `agent_servers` entries. In ACP v1 the editor calls `session/new` with a working directory and MCP servers. Session loading depends on the advertised capability. The controlling client sends `session/prompt`, and the agent sends `session/update` to report progress and changes in that session. This is enough to define a controlled integration experiment. It gives an external relay no documented right to submit a turn through a second client to a Zed-owned thread. Confirm the selected agent actually mounts the role MCP server, and treat its tool approvals and session persistence as part of that host pair's contract. [Zed external agents](https://zed.dev/docs/ai/external-agents), [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup), [ACP prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn).

The reviewed Zed surfaces do not establish a stable native startup/close hook or an idle-thread submission API with a busy response and a stable transcript binding. MCP connection and tool-list changes establish reachability. They do not establish whether the original visible thread can accept a turn. No automatic wake is proposed for either Zed path.

### Z.ai ZCode

The existing `zcode` host name refers to Z.ai's ZCode, whose workspace MCP config uses `.zcode/config.json`. Its documented user and workspace scopes and UI MCP support give a manual path to test. The existing Synloq stand observed `runtimeMcpServerCount: 0` on API-created sessions even with workspace configuration detected. That observation applies to the tested version and route. The remaining path is to open both visible role chats in ZCode UI, verify role-specific tool exposure, then follow the existing runbook. Keep ZCode separate from the Zed result. [ZCode MCP docs](https://zcode.z.ai/en/docs/mcp-services), [Synloq ZCode runbook](../runbooks/2026-11-14-zcode-live-dod.md), [Recorded client evidence](../../test/e2e/real-clients.md).

## #163: DeepSeek API, existing clients, and DeepSeek Harness

### DeepSeek as a provider

The DeepSeek Chat Completions endpoint accepts client-owned tool schemas and returns tool calls. The client executes tools, associates results by `tool_call_id`, and supplies conversation state in later requests. Streaming delivers generation deltas via SSE. Clients using thinking mode with tool calls must preserve the required reasoning fields across the tool sequence. These API capabilities can power a host that already mounts Synloq MCP. They do not supply the visible chat, the MCP process, tool permission policy, or lifecycle and admission for a later turn. [Tool calls](https://api-docs.deepseek.com/guides/tool_calls/), [Thinking mode](https://api-docs.deepseek.com/guides/thinking_mode/), [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/).

DeepSeek documents integrations with OpenCode and Claude Code. Swapping providers keeps the existing host's role configuration, tool approval and session semantics in scope. Keep inference credentials in the host's provider configuration and Synloq role credentials in their generated credential files. Validate the full tool turn with the selected model, including tool results and required reasoning when enabled. A provider error or slow completion establishes an inference outcome only. Recheck the durable proof for the exact combination before claiming active delivery, particularly the Claude Code path where proof depends on transcript structure and correlated tool evidence. [OpenCode integration](https://api-docs.deepseek.com/quick_start/agent_integrations/opencode/), [Claude Code integration](https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/), [Synloq Claude acceptance](../testing/2026-11-17-claude-code-live.md).

### DeepSeek Harness (`dsh`)

DeepSeek's Cordis-based harness has a Web UI with workspace-bound visible sessions and a permission policy. Its official `@deepseek-ai/dsh-mcp-client` plugin connects a configured stdio server and registers server-qualified tools within a Cordis scope. The plugin documents connection status, reconnection and startup errors. Missing tools can coexist with a running harness after an optional plugin fails, so a running Web UI or a listed tool by itself is insufficient evidence. [Harness repository](https://github.com/deepseek-ai/deepseek-harness), [Web UI guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/index.md), [MCP client configuration](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md), [MCP scope and permissions](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/mcp.md).

Use the existing dsh inbox runbook with current auth-v2 role configs: one role server per profile and one operator-opened Web UI session per role. Pin the harness and plugin versions because the runbook's historical config sketch and current upstream source may differ. Confirm actual scope and tool availability after reconnect. If the Web UI build cannot keep the other role's server out of the current session, do not interpret separate profiles as enforcement. Use separate local configurations/processes if needed for a controlled pilot. [Synloq dsh runbook](../runbooks/2026-11-14-deepseek-harness-live-dod.md), [Auth-v2 rollout](../security/transport-auth-v2.md).

The upstream session subsystem documents a durable event log. This is a starting point for state research and does not prove that a plugin can safely resume an existing operator-visible session. Before considering active delivery, verify an advertised interface for binding a visible session to a role, observing user turns and closure, and admitting precisely one idle turn with an explicit busy outcome. Require a reproducible link from the admission to the visible transcript and relay records. Until then the Synloq status is inbox-only with role state `unknown`. [Harness session subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session.md).

## Smallest acceptance and effort

1. Pin the host, MCP plugin or ACP agent if applicable, provider/model, and Synloq revision. Use a throwaway project with its own relay state. Use synthetic bodies because contexts and tool results sent for remote inference leave the local host.
2. Open two visible role sessions and confirm each session's tool namespace. In the documented host permission flow, exercise a harmless approved call and a denied call. Check that the denied operation produces no durable change. Screenshots alone do not establish tool availability, origin or denial.
3. Send one synthetic question, open the receiver and read/ACK/reply, then confirm the reply in the sender on the original thread. Replay an identical send with the same key and verify the same message ID. Verify that the sender cannot ACK its own outgoing message. Restart the isolated relay with the same DB and confirm order, ACKs and deduplication against it. Record redacted identifiers and outcomes without token material.
4. Treat active delivery as a separate pilot. Require documented admission to the original visible session, an observable busy refusal, no duplicate turn after restart, and matching durable tool/ACK and transcript evidence. If ownership, permission or admission is ambiguous, stop at the inbox verdict.

Estimate per host under a working provider account: about half to one day for setup and the manual inbox pilot. A controlled ACP or dsh lifecycle spike would take roughly two to four days once a suitable public surface is identified, before production work or a delivery claim. No committed runtime or adapter change is needed for the recommended next steps.
