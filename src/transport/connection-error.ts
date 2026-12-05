import { SynloqError } from "../domain/errors.js";

export function hasErrorCode(error: unknown, code: string, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === code) return true;
  if ("cause" in error && hasErrorCode(error.cause, code, depth + 1)) return true;
  return (
    "errors" in error &&
    Array.isArray(error.errors) &&
    error.errors.some((nested) => hasErrorCode(nested, code, depth + 1))
  );
}

/** Never include untrusted exception text, request bodies, or credentials. */
export function relayConnectionError(cause: unknown): SynloqError {
  const reason =
    ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ETIMEDOUT"].find((code) =>
      hasErrorCode(cause, code),
    ) ?? "transport failure";
  const error = new SynloqError(
    "STORAGE_FAILURE",
    `Synloq relay unreachable (${reason}). Check the relay process and its startup diagnostics; run synloq doctor for this project.`,
  );
  error.cause = cause;
  return error;
}

/**
 * Issue #208, stage 1: a transport failure on the auth challenge means the
 * operation was never submitted — a blind retry is safe. Same STORAGE_FAILURE
 * as any dead-relay case, but with the not-submitted guarantee spelled out.
 */
export function relayChallengeError(cause: unknown): SynloqError {
  const reason =
    ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ETIMEDOUT"].find((code) =>
      hasErrorCode(cause, code),
    ) ?? "transport failure";
  const error = new SynloqError(
    "STORAGE_FAILURE",
    `Synloq relay unreachable (${reason}); the operation was not submitted, safe to retry. ` +
      "Check the relay process and its startup diagnostics; run synloq doctor for this project.",
  );
  error.cause = cause;
  return error;
}

/**
 * Issue #208, stage 2, send/reply only: the connection or the response was
 * lost AFTER the message was submitted — the relay may already have committed
 * it. No commit is inferred from the error; the actionable path is the
 * relay's own idempotency: retry the identical payload with the same
 * idempotency key. The dedup promise is valid ONLY for send/reply, the routes
 * with an idempotency key.
 */
export function sendReplyUncertain(cause: unknown): SynloqError {
  const error = new SynloqError(
    "DELIVERY_UNCERTAIN",
    "Synloq relay did not confirm the submitted operation: the connection or the response was " +
      "lost after submission, so the message may or may not be stored. Retry the identical " +
      "payload with the same idempotency key — the relay deduplicates and returns the original " +
      "message — and verify via synloq_inbox or synloq status.",
  );
  error.cause = cause;
  return error;
}

/**
 * Issue #208, stage 2, noteWrite (PUT /v1/notes): same uncertainty class as
 * mutationUncertain, but the verify hint is specific — only synloq_note_read
 * with the same key shows whether the note landed (operator request via the
 * staff1 review). Still no dedup promise.
 */
export function noteWriteUncertain(cause: unknown): SynloqError {
  const error = new SynloqError(
    "DELIVERY_UNCERTAIN",
    "Synloq relay did not confirm the submitted operation: the connection or the response was " +
      "lost after submission, so the note may or may not have been written. Verify the current " +
      "state via synloq_note_read with the same key before retrying — this operation has no " +
      "automatic deduplication.",
  );
  error.cause = cause;
  return error;
}

/**
 * Issue #208, stage 2, mutating calls WITHOUT an idempotency key
 * (pause/resume/replaceSession/noteWrite/session routes/ack/...): the same
 * uncertainty, but there is no dedup — repeating the call may apply the
 * effect twice (e.g. replaceSession bumps the generation). Never promise a
 * dedup here; the only safe hint is to verify state before any retry.
 */
export function mutationUncertain(cause: unknown): SynloqError {
  const error = new SynloqError(
    "DELIVERY_UNCERTAIN",
    "Synloq relay did not confirm the submitted operation: the connection or the response was " +
      "lost after submission, so the operation may or may not have been applied. Verify the " +
      "current state before retrying (for example via synloq status or synloq_inbox) — this " +
      "operation has no automatic deduplication.",
  );
  error.cause = cause;
  return error;
}
