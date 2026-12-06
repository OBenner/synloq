import { z } from "zod";
import { SynloqError } from "./errors.js";

export const MAX_TEXT_BYTES = 32 * 1024;

/** Thread chain-depth safety invariant (#211): a send whose computed depth
 * exceeds it is rejected with a visible stop. Not a manifest setting — a
 * protocol-level bound against runaway reply loops. */
export const THREAD_CHAIN_MAX_DEPTH = 50;
export const agentId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

export function isReservedAgentId(id: string): boolean {
  return id === "relay" || id === "operator";
}

export function requireParticipantAgentId(id: string): void {
  if (isReservedAgentId(id)) {
    throw new SynloqError(
      "SENDER_RESERVED",
      `reserved agent id '${id}' cannot act as a participant`,
    );
  }
}

export const sendMessageInputSchema = z
  .object({
    project: z.string().min(1).max(128),
    from: agentId,
    to: agentId,
    text: z
      .string()
      .min(1)
      .refine(
        (text) => Buffer.byteLength(text, "utf8") <= MAX_TEXT_BYTES,
        "text exceeds 32768 bytes",
      ),
    expectsReply: z.boolean(),
    inReplyTo: z.string().uuid().optional(),
    idempotencyKey: z.string().min(1).max(128),
  })
  .strict();

export type SendMessageInput = z.infer<typeof sendMessageInputSchema>;
export const parseSendMessageInput = (input: unknown): SendMessageInput =>
  sendMessageInputSchema.parse(input);

export interface Message extends SendMessageInput {
  id: string;
  threadId: string;
  createdAt: string;
  deliveryState: "stored" | "submitted" | "delivered" | "acked";
}

export interface Participant {
  project: string;
  agentId: string;
  title: string;
  role: string;
  // Issue #108: enrichment fields. `notes` is an optional operator-authored
  // manifest annotation; `reach` is a derived English reachability tag added
  // by the relay for synloq_list. Host placement stays local configuration
  // and is NOT part of this API — the relay derives `reach` from its own
  // directory snapshot instead.
  notes?: string;
  reach?: string;
}
