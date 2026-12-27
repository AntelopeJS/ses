import assert from "node:assert";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type EmailResponse,
  Send,
  SendBatch,
} from "@antelopejs/interface-email";

import { destroy } from "../index";
import type { Fault } from "./stand-in/server";
import {
  assertNotSent,
  batchMessages,
  recipient,
  useStandIn,
} from "./support/ses";

const EMAIL = { to: recipient("fail"), subject: "Hello", text: "Body" };

const TIMEOUT_MS = 300;

const INTERNAL_FAILURE: Fault = {
  kind: "error",
  status: 500,
  type: "InternalFailure",
  message: "Try again later.",
};

function assertUnknown(response: EmailResponse | undefined): void {
  assert.ok(response);
  assert.equal(response.success, false);
  assert.equal(response.status, "unknown");
  assert.equal(response.error?.code, "OUTCOME_UNKNOWN");
  assert.equal(response.error?.retryable, false);
}

describe("An unknown outcome", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  beforeEach(() => {
    ses.configure({ requestTimeout: TIMEOUT_MS });
  });

  const faults: [string, Fault][] = [
    ["the connection drops before the answer", { kind: "drop" }],
    ["SES never answers", { kind: "hang" }],
    ["the answer stops halfway", { kind: "stall" }],
    ["the answer is not that of SES", { kind: "garbage" }],
    ["SES fails on its side", INTERNAL_FAILURE],
  ];

  for (const [name, fault] of faults) {
    it(`is reported in bounded time and not retried when ${name}`, async () => {
      standIn.faults.push(fault);
      const started = performance.now();
      const response = await Send(EMAIL);

      assertUnknown(response);
      assert.ok(performance.now() - started < TIMEOUT_MS * 5);
      assert.equal(standIn.count("SendEmail"), 1);
    });
  }

  it("covers every message of a bulk call, and none of the other calls", async () => {
    standIn.faults.push({ kind: "drop" });
    const result = await SendBatch({ messages: batchMessages(60) });

    const unknown = result.responses.filter(
      ({ status }) => status === "unknown",
    );
    unknown.forEach(assertUnknown);
    assert.ok([10, 50].includes(unknown.length));
    assert.equal(result.failed, unknown.length);
    assert.equal(standIn.count("SendBulkEmail"), 2);
    assert.equal(standIn.count("SendEmail"), 0);
  });
});

describe("A request that never left", () => {
  const ses = useStandIn();

  it("is reported as not sent, and safe to retry, when nothing listens", async () => {
    ses.configure({ endpoint: "http://127.0.0.1:1", maxSendRate: 10 });

    assertNotSent(await Send(EMAIL), { code: "SEND_FAILED", retryable: true });
  });
});

describe("A module destroyed during a batch", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  it("still answers which emails SES took, and which are safe to retry", async () => {
    ses.configure({ maxSendRate: 1 });
    const batch = SendBatch({ messages: batchMessages(20) });
    await sleep(300);
    destroy();
    const { responses } = await batch;

    assert.equal(standIn.account.delivered.length, 1);
    assert.equal(responses.length, 20);
    assert.equal(responses[0]?.success, true);
    for (const response of responses.slice(1)) {
      assertNotSent(response, { code: "RATE_LIMITED", retryable: true });
    }
  });
});

describe("A slow API", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  beforeEach(() => {
    standIn.latency = TIMEOUT_MS * 10;
  });

  it("fails a batch in the time of its calls, not of its messages", async () => {
    ses.configure({ requestTimeout: TIMEOUT_MS, maxSendRate: 1000 });
    const started = performance.now();
    const result = await SendBatch({ messages: batchMessages(400) });

    assert.equal(result.failed, 400);
    result.responses.forEach(assertUnknown);
    assert.ok(performance.now() - started < TIMEOUT_MS * 8);
  });

  it("sends nothing while it does not give the account's rate, and says a retry is safe", async () => {
    ses.configure({ requestTimeout: TIMEOUT_MS });
    const started = performance.now();
    const result = await SendBatch({ messages: batchMessages(400) });

    assert.equal(result.failed, 400);
    for (const response of result.responses) {
      assertNotSent(response, { code: "SEND_FAILED", retryable: true });
    }
    assert.ok(performance.now() - started < TIMEOUT_MS * 8);
    assert.equal(standIn.count("SendBulkEmail"), 0);
  });
});

describe("Connections", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  it("are reused by sends that follow each other", async () => {
    for (let index = 0; index < 10; index += 1) {
      await Send(EMAIL);
    }

    assert.equal(standIn.count("SendEmail"), 10);
    assert.equal(standIn.connections, 1);
  });

  it("stay at 50 however many emails are sent at once", async () => {
    standIn.latency = 20;
    const responses = await Promise.all(
      Array.from({ length: 200 }, () => Send(EMAIL)),
    );

    assert.ok(responses.every(({ success }) => success));
    assert.equal(standIn.peakInFlight, 50);
    assert.ok(standIn.connections <= 50, `${standIn.connections} connections`);
  });
});
