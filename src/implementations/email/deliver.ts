import { setTimeout as sleep } from "node:timers/promises";
import {
  type Attachment as SesAttachment,
  type BulkEmailEntryResult,
  BulkEmailStatus,
} from "@aws-sdk/client-sesv2";

import { toSendBulkEmail } from "./bulk";
import type { SesClient } from "./client";
import type { Lane } from "./gate";
import {
  type LiteralEmail,
  type TemplatedEmail,
  recipientCount,
  toSendEmail,
} from "./message";
import { type SendOutcome, failure, unknownOutcome } from "./outcome";
import { type Runtime, getRuntime } from "./runtime";

const MAX_ATTEMPTS = 4;

const FIRST_BACKOFF_MS = 500;

function toOutcome(result: BulkEmailEntryResult | undefined): SendOutcome {
  if (!result?.Status) {
    return unknownOutcome("its answer holds no result for this email");
  }
  const { Status: status, MessageId: value, Error: detail } = result;
  if (status === BulkEmailStatus.SUCCESS) {
    return { kind: "accepted", value };
  }
  const isThrottled = status === BulkEmailStatus.ACCOUNT_THROTTLED;
  return failure(status, detail ?? status, {
    reason: isThrottled ? "throttled" : "other",
    retryable:
      isThrottled ||
      status === BulkEmailStatus.TRANSIENT_FAILURE ||
      status === BulkEmailStatus.ACCOUNT_DAILY_QUOTA_EXCEEDED,
  });
}

type Email = LiteralEmail | TemplatedEmail;

/** The API call that sends some emails, with one outcome per email. */
type Call<T extends Email> = (
  client: SesClient,
  emails: T[],
) => Promise<SendOutcome[]>;

async function sendOne(
  client: SesClient,
  email: Email,
  attachments: SesAttachment[],
): Promise<SendOutcome> {
  const result = await client.sendEmail(toSendEmail(email, attachments));
  return result.kind === "accepted"
    ? { kind: "accepted", value: result.value.MessageId }
    : result;
}

/** Sends emails with `SendBulkEmail`, or with `SendEmail` when a single one is left to send. */
async function sendTogether(
  client: SesClient,
  emails: LiteralEmail[],
  attachments: SesAttachment[],
): Promise<SendOutcome[]> {
  const [first, ...rest] = emails;
  if (!first) {
    return [];
  }
  if (rest.length === 0) {
    return [await sendOne(client, first, attachments)];
  }
  const result = await client.sendBulkEmail(
    toSendBulkEmail([first, ...rest], attachments),
  );
  return emails.map((_email, index) =>
    result.kind === "accepted"
      ? toOutcome(result.value.BulkEmailEntryResults?.[index])
      : result,
  );
}

/** Waits for a turn within the sending rate, then makes the call. */
async function atRate<T extends Email>(
  { client, gate, rate }: Runtime,
  lane: Lane,
  emails: T[],
  call: Call<T>,
): Promise<SendOutcome[]> {
  const allowed = await rate.current();
  if (allowed.kind === "failed") {
    return emails.map(() => allowed);
  }
  const admitted = await gate.enter(
    lane,
    recipientCount(emails),
    allowed.value,
  );
  if (!admitted) {
    return emails.map(() =>
      failure(
        "RATE_LIMITED",
        "The email was not sent: too many emails wait for the account's sending rate",
        { retryable: true },
      ),
    );
  }
  try {
    return await call(client, emails);
  } finally {
    gate.leave();
  }
}

function isThrottled(outcome: SendOutcome): boolean {
  return outcome.kind === "failed" && outcome.reason === "throttled";
}

/** Sends emails in one call, and sends again only those SES throttled, after a growing pause. */
async function retryThrottled<T extends Email>(
  lane: Lane,
  emails: T[],
  call: Call<T>,
): Promise<SendOutcome[]> {
  const runtime = getRuntime();
  let outcomes = await atRate(runtime, lane, emails, call);
  for (
    let attempt = 1;
    attempt < MAX_ATTEMPTS && outcomes.some(isThrottled);
    attempt += 1
  ) {
    await sleep(FIRST_BACKOFF_MS * 2 ** (attempt - 1) * (1 + Math.random()));
    const throttled = emails.filter((_email, index) => {
      const outcome = outcomes[index];
      return outcome !== undefined && isThrottled(outcome);
    });
    const retried = (await atRate(runtime, lane, throttled, call)).values();
    outcomes = outcomes.map((outcome) =>
      isThrottled(outcome) ? (retried.next().value ?? outcome) : outcome,
    );
  }
  return outcomes;
}

/** Sends one email with `SendEmail`. */
export async function deliverOne(
  lane: Lane,
  email: Email,
  attachments: SesAttachment[],
): Promise<SendOutcome> {
  const [outcome] = await retryThrottled(lane, [email], async (client) => [
    await sendOne(client, email, attachments),
  ]);
  return outcome ?? unknownOutcome("no call was made");
}

/**
 * Sends emails with one `SendBulkEmail` call. When SES refuses the whole call for its content, nothing was
 * sent, so each email then goes alone and only the one at fault fails.
 */
export async function deliverBulk(
  emails: LiteralEmail[],
  attachments: SesAttachment[],
): Promise<SendOutcome[]> {
  const outcomes = await retryThrottled("batch", emails, (client, pending) =>
    sendTogether(client, pending, attachments),
  );
  if (emails.length === 1) {
    return outcomes;
  }
  return Promise.all(
    outcomes.map(async (outcome, index) => {
      const email = emails[index];
      return email && outcome.kind === "failed" && outcome.reason === "content"
        ? deliverOne("batch", email, attachments)
        : outcome;
    }),
  );
}
