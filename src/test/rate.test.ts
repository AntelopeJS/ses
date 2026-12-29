import assert from "node:assert";
import { setTimeout as sleep } from "node:timers/promises";
import { Send, SendBatch } from "@antelopejs/interface-email";

import type { StandIn } from "./stand-in/server";
import {
  assertDelivered,
  assertNotSent,
  batchMessages,
  recipient,
  useStandIn,
} from "./support/ses";

const EMAIL = { to: recipient("rate"), subject: "Hello", text: "Body" };

const JUST_UNDER_A_SECOND_MS = 900;

function busiestStretch(standIn: StandIn): number {
  const sends = standIn.requests.filter(({ recipients }) => recipients > 0);
  return Math.max(
    ...sends.map(({ at }) =>
      sends
        .filter(
          (other) => other.at >= at && other.at < at + JUST_UNDER_A_SECOND_MS,
        )
        .reduce((sum, { recipients }) => sum + recipients, 0),
    ),
  );
}

describe("Sending rate", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  it("spreads concurrent sends over the account's rate, read once", async () => {
    standIn.account.maxSendRate = 5;
    const responses = await Promise.all(
      Array.from({ length: 12 }, () => Send(EMAIL)),
    );
    const followUp = await Send(EMAIL);

    assert.ok([...responses, followUp].every(({ success }) => success));
    assert.equal(standIn.count("GetAccount"), 1);
    assert.equal(standIn.count("SendEmail"), 13);
    assert.equal(busiestStretch(standIn), 5);
  });

  it("counts recipients and not emails", async () => {
    standIn.account.maxSendRate = 4;
    const to = [recipient(1), recipient(2), recipient(3)];
    await Promise.all([1, 2].map(() => Send({ ...EMAIL, to })));

    assert.equal(standIn.count("SendEmail"), 2);
    assert.equal(busiestStretch(standIn), 3);
  });

  it("takes maxSendRate over the account's rate, without asking for it", async () => {
    ses.configure({ maxSendRate: 3 });
    await SendBatch({ messages: batchMessages(6) });

    assert.equal(standIn.count("GetAccount"), 0);
    assert.equal(busiestStretch(standIn), 3);
  });

  it("falls back to the sandbox rate of one per second when the key may not read the account", async () => {
    standIn.account.isReadable = false;
    const started = performance.now();
    const responses = await Promise.all([Send(EMAIL), Send(EMAIL)]);

    assert.ok(responses.every(({ success }) => success));
    assert.ok(performance.now() - started > JUST_UNDER_A_SECOND_MS);
  });

  it("lets a single send pass before the rest of a batch", async () => {
    ses.configure({ maxSendRate: 2 });
    const batch = SendBatch({ messages: batchMessages(10) });
    await sleep(100);
    const single = await Send(EMAIL);
    const deliveredBefore = standIn.account.delivered.length;
    await batch;

    assertDelivered(ses, single, { to: [recipient("rate")] });
    assert.ok(deliveredBefore <= 5, `${deliveredBefore} emails went first`);
  });
});

describe("Throttling", () => {
  const { standIn } = useStandIn();

  const throttled = {
    kind: "error",
    status: 429,
    type: "TooManyRequestsException",
  } as const;

  it("sends a throttled email again, once SES has refused it", async () => {
    standIn.faults.push({
      ...throttled,
      message: "Maximum sending rate exceeded.",
    });
    const response = await Send(EMAIL);

    assert.equal(response.success, true);
    assert.equal(standIn.count("SendEmail"), 2);
    assert.equal(standIn.account.delivered.length, 1);
  });

  it("stops after four attempts, and says a retry may work", async () => {
    standIn.faults.push(
      ...Array.from({ length: 10 }, () => ({
        ...throttled,
        message: "Maximum sending rate exceeded.",
      })),
    );
    const response = await Send(EMAIL);

    assertNotSent(response, {
      code: "TooManyRequestsException",
      retryable: true,
    });
    assert.equal(standIn.count("SendEmail"), 4);
  });

  it("does not repeat a send refused for the daily quota", async () => {
    standIn.faults.push({
      ...throttled,
      message: "Daily message quota exceeded.",
    });
    const response = await Send(EMAIL);

    assertNotSent(response, {
      code: "TooManyRequestsException",
      retryable: true,
    });
    assert.equal(standIn.count("SendEmail"), 1);
  });
});
