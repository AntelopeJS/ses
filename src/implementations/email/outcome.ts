import type { EmailError } from "@antelopejs/interface-email";

/**
 * Why SES did not take an email:
 * - `throttled`: over the sending rate, so the same request can be sent again after a pause;
 * - `content`: SES refused the request for what it holds, so a bulk request may hold one bad email among good ones;
 * - `other`: anything else.
 */
export type FailureReason = "throttled" | "content" | "other";

export interface Failure {
  kind: "failed";
  reason: FailureReason;
  error: EmailError;
}

/** SES may or may not have taken the email: the request left, and no usable answer came back. */
export interface Unknown {
  kind: "unknown";
  error: EmailError;
}

export type CallResult<T> = { kind: "accepted"; value: T } | Failure | Unknown;

/** What became of one email. The accepted value is the SES message ID. */
export type SendOutcome = CallResult<string | undefined>;

export function failure(
  code: string,
  message: string,
  options: { reason?: FailureReason; retryable?: boolean } = {},
): Failure {
  const { reason = "other", retryable = false } = options;
  return { kind: "failed", reason, error: { code, message, retryable } };
}

export function unknownOutcome(cause: string): Unknown {
  return {
    kind: "unknown",
    error: {
      code: "OUTCOME_UNKNOWN",
      message: `SES may have accepted the email: ${cause}. Check before you send it again.`,
      retryable: false,
    },
  };
}

/** An email this module refuses before it reaches SES. */
export class RefusedEmail extends Error {
  readonly emailError: EmailError;

  constructor(
    code: string,
    message: string,
    options: { field?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.emailError = { code, message, retryable: false, ...options };
  }
}
