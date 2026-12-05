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
 * Issue #208, stage 2: the connection or the response was lost AFTER a
 * mutating request was submitted — the relay may already have committed it.
 * No commit is inferred from the error; the actionable path is the relay's
 * own idempotency: retry the identical payload with the same idempotency key.
 */
export function deliveryUncertainAfterSubmit(cause: unknown): SynloqError {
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
