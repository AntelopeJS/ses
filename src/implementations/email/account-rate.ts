import { setTimeout as sleep } from "node:timers/promises";
import { Logging } from "@antelopejs/interface-core/logging";

import type { SesClient } from "./client";
import { type CallResult, type Failure, failure } from "./outcome";

/** The rate of a sandbox account, the lowest SES gives. Used when the key may not read the account's own. */
const SANDBOX_RATE = 1;

const REFRESH_MS = 3_600_000;

const RETRY_LOOKUP_MS = 60_000;

/** SES allows one `GetAccount` per second and account, which processes that start together share. */
const LOOKUP_ATTEMPTS = 4;

const LOOKUP_PAUSE_MS = 1000;

const DENIED_ERRORS = new Set(["AccessDeniedException", "NotAuthorized"]);

/** The sending rate to respect: the configured one, else the account's, read once an hour. */
export class AccountRate {
  private known: number | undefined;
  private refreshAt = 0;
  private lookup: Promise<CallResult<number>> | undefined;

  constructor(
    private readonly configured: number | undefined,
    private readonly client: SesClient,
  ) {}

  /** The rate in recipients per second, or why SES cannot be asked for it. No email can go out then. */
  async current(): Promise<{ kind: "accepted"; value: number } | Failure> {
    const known = this.configured ?? this.known;
    if (
      known !== undefined &&
      (this.configured !== undefined || performance.now() < this.refreshAt)
    ) {
      return { kind: "accepted", value: known };
    }

    this.lookup ??= this.read().finally(() => {
      this.lookup = undefined;
    });
    const result = await this.lookup;
    if (result.kind === "accepted") {
      this.remember(result.value, REFRESH_MS);
      return result;
    }
    const fallback =
      known ??
      (DENIED_ERRORS.has(result.error.code) ? SANDBOX_RATE : undefined);
    if (fallback === undefined) {
      return result.kind === "failed"
        ? result
        : failure(
            "SEND_FAILED",
            "The email was not sent: SES did not give the account's sending rate",
            { retryable: true },
          );
    }
    if (performance.now() >= this.refreshAt) {
      this.remember(fallback, RETRY_LOOKUP_MS);
      Logging.Warn(
        `[ses/email] Cannot read the account's sending rate (${result.error.message}). Sending to ${fallback} recipient(s) per second. Allow ses:GetAccount or set maxSendRate.`,
      );
    }
    return { kind: "accepted", value: fallback };
  }

  private remember(rate: number, duration: number): void {
    this.known = rate;
    this.refreshAt = performance.now() + duration;
  }

  private async read(): Promise<CallResult<number>> {
    let result = await this.client.getMaxSendRate();
    for (
      let attempt = 1;
      attempt < LOOKUP_ATTEMPTS &&
      result.kind === "failed" &&
      result.reason === "throttled";
      attempt += 1
    ) {
      await sleep(LOOKUP_PAUSE_MS * (1 + Math.random()));
      result = await this.client.getMaxSendRate();
    }
    return result;
  }
}
