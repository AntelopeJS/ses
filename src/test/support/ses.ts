import assert from "node:assert";
import type {
  BatchEmailMessage,
  BatchEmailResponse,
  EmailError,
  EmailResponse,
} from "@antelopejs/interface-email";

import type { SesConfig } from "../../implementations/email/config";
import { openRuntime } from "../../implementations/email/runtime";
import { ACCESS_KEY_ID } from "../stand-in/account";
import { StandIn } from "../stand-in/server";
import type { DeliveredEmail } from "../stand-in/wire";

/** Whether the suites run on a real SES account. See `docs/4.testing.md`. */
export const IS_LIVE = process.env.SES_TEST_LIVE === "1";

export const SENDER = process.env.SES_TEST_FROM ?? "sender@example.com";

/** A distinct address of the SES mailbox simulator, which accepts every email and costs no reputation. */
export function recipient(label: string | number): string {
  return `success+${label}@simulator.amazonses.com`;
}

function liveConfig(): SesConfig {
  if (process.env.SES_TEST_FROM === undefined) {
    throw new Error("SES_TEST_LIVE needs SES_TEST_FROM, a verified sender");
  }
  return { defaultSender: { email: SENDER } };
}

/** The API a suite talks to: a stand-in of its own, or SES itself in a live run. */
export class SesTarget {
  readonly standIn = new StandIn();

  /** Points the module at the target, with these settings on top. */
  configure(overrides: SesConfig = {}): void {
    openRuntime(
      IS_LIVE
        ? { ...liveConfig(), ...overrides }
        : {
            region: "eu-west-1",
            endpoint: this.standIn.endpoint,
            credentials: {
              accessKeyId: ACCESS_KEY_ID,
              secretAccessKey: "secret",
            },
            defaultSender: { email: SENDER },
            ...overrides,
          },
    );
  }
}

/** Checks that SES accepted an email, and that the stand-in delivered these parts of it. SES shows a live run no such copy. */
export function assertDelivered(
  { standIn }: SesTarget,
  response: EmailResponse | undefined,
  expected: Partial<DeliveredEmail>,
): void {
  assert.ok(response);
  assert.deepStrictEqual(response.error, undefined);
  assert.equal(response.success, true);
  assert.equal(response.status, "queued");
  assert.equal(response.provider, "ses");
  assert.ok(response.messageId);
  if (IS_LIVE) {
    return;
  }
  const delivered = standIn.account.delivered.find(
    ({ messageId }) => messageId === response.messageId,
  );
  assert.ok(delivered, "SES accepted the email and never delivered it");
  assert.deepStrictEqual({ ...delivered, ...expected }, delivered);
}

/** The messages of a batch, each with its own recipient, subject, text and `batchId`. */
export function batchMessages(
  count: number,
  build: (index: number) => Partial<BatchEmailMessage> = () => ({}),
): BatchEmailMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    to: recipient(index),
    subject: `Subject ${index}`,
    text: `Text ${index}`,
    batchId: `id-${index}`,
    ...build(index),
  }));
}

/** Checks that a batch answered for each of `batchMessages(count)`, in their order. */
export function assertInOrder(result: BatchEmailResponse, count: number): void {
  assert.deepStrictEqual(
    result.responses.map(({ index, batchId, recipient: to }) => [
      index,
      batchId,
      to,
    ]),
    Array.from({ length: count }, (_, index) => [
      index,
      `id-${index}`,
      recipient(index),
    ]),
  );
}

/** Checks that an email was not sent, for this reason. The message of the error is left to SES. */
export function assertNotSent(
  response: EmailResponse | undefined,
  expected: Omit<EmailError, "message">,
): void {
  assert.ok(response);
  assert.equal(response.success, false);
  assert.equal(response.status, "failed");
  const { message, ...error } = response.error ?? { message: "" };
  assert.ok(message);
  assert.deepStrictEqual(error, expected);
}

function useTarget(): SesTarget {
  const target = new SesTarget();
  before(() => target.standIn.start());
  beforeEach(() => {
    target.standIn.reset();
    target.configure();
  });
  after(() => target.standIn.stop());
  return target;
}

/** For tests that hold on a real account as well as on the stand-in. */
export function useSes(): SesTarget {
  return useTarget();
}

/** For tests that script the API's failures or read its log. A live run skips them. */
export function useStandIn(): SesTarget {
  before(function skipLive() {
    if (IS_LIVE) {
      this.skip();
    }
  });
  return useTarget();
}
