import type { EmailError, EmailResponse } from "@antelopejs/interface-email";

import type { SendOutcome } from "./outcome";

export const PROVIDER_NAME = "ses";

export function createSuccessResponse(messageId?: string): EmailResponse {
  return {
    success: true,
    status: "queued",
    messageId,
    timestamp: new Date(),
    provider: PROVIDER_NAME,
  };
}

export function createErrorResponse(
  error: EmailError,
  status: "failed" | "unknown" = "failed",
): EmailResponse {
  return {
    success: false,
    status,
    error,
    timestamp: new Date(),
    provider: PROVIDER_NAME,
  };
}

export function toResponse(outcome: SendOutcome): EmailResponse {
  return outcome.kind === "accepted"
    ? createSuccessResponse(outcome.value)
    : createErrorResponse(outcome.error, outcome.kind);
}
