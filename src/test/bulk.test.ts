import assert from "node:assert";
import { SendBatch } from "@antelopejs/interface-email";

import type { StandIn } from "./stand-in/server";
import {
  assertInOrder,
  assertNotSent,
  batchMessages,
  recipient,
  useStandIn,
} from "./support/ses";

function recipientsPerCall(standIn: StandIn): number[] {
  return standIn.requests
    .filter(({ operation }) => operation === "SendBulkEmail")
    .map(({ recipients }) => recipients);
}

describe("Bulk calls of SendBatch", () => {
  const ses = useStandIn();
  const { standIn } = ses;

  it("sends 120 messages in three bulk calls, split at the 50 recipients SES takes", async () => {
    const result = await SendBatch({ messages: batchMessages(120) });

    assert.equal(result.success, true);
    assertInOrder(result, 120);
    assert.equal(standIn.count("SendEmail"), 0);
    assert.deepStrictEqual(
      recipientsPerCall(standIn).sort((a, b) => b - a),
      [50, 50, 20],
    );
    assert.equal(standIn.account.delivered.length, 120);
  });

  it("counts cc and bcc in the 50 recipients of a call", async () => {
    await SendBatch({
      messages: batchMessages(20, (index) => ({
        cc: [recipient(`cc${index}`), recipient(`cd${index}`)],
        bcc: recipient(`bcc${index}`),
      })),
    });

    assert.deepStrictEqual(
      recipientsPerCall(standIn).sort((a, b) => b - a),
      [48, 32],
    );
  });

  it("keeps a bulk call within the account's rate per second", async () => {
    standIn.account.maxSendRate = 14;
    ses.configure();
    const result = await SendBatch({ messages: batchMessages(28) });

    assert.equal(result.success, true);
    assert.deepStrictEqual(recipientsPerCall(standIn), [14, 14]);
  });

  it("separates messages that differ in what a bulk call holds once", async () => {
    const report = [{ filename: "r.txt", content: Buffer.from("r") }];
    const options = [
      {},
      { from: "other@example.com" },
      { tracking: { opens: false } },
      { attachments: report },
    ];
    await SendBatch({
      messages: batchMessages(8, (index) => options[Math.floor(index / 2)]),
    });

    assert.equal(standIn.count("SendBulkEmail"), 4);
    assert.deepStrictEqual(
      standIn.account.delivered.map((email) => [
        email.to[0],
        email.from,
        email.openTracking,
        email.attachments.length,
      ]),
      Array.from({ length: 8 }, (_, index) => [
        recipient(index),
        [2, 3].includes(index) ? "other@example.com" : "sender@example.com",
        [4, 5].includes(index) ? "DISABLED" : undefined,
        index > 5 ? 1 : 0,
      ]),
    );
  });

  it("sends text with template tags alone, so that SES does not substitute them", async () => {
    await SendBatch({
      messages: batchMessages(3, (index) =>
        index === 1 ? { text: "Use {{html}} here" } : {},
      ),
    });

    assert.equal(standIn.count("SendBulkEmail"), 1);
    assert.equal(standIn.count("SendEmail"), 1);
    const texts = standIn.account.delivered.map(({ text }) => text);
    assert.deepStrictEqual(
      new Set(texts),
      new Set(["Text 0", "Text 2", "Use {{html}} here"]),
    );
  });

  it("sends text that holds half an emoji alone, so that a refusal of it fails no other message", async () => {
    await SendBatch({
      messages: batchMessages(4, (index) =>
        index === 1 ? { text: "Cut \ud83d" } : { text: `Whole ${index} 😀` },
      ),
    });

    const alone = standIn.account.delivered.filter(
      ({ operation }) => operation === "SendEmail",
    );
    assert.deepStrictEqual(
      alone.map(({ to }) => to),
      [[recipient(1)]],
    );
    assert.equal(standIn.count("SendBulkEmail"), 1);
  });
});

describe("Bulk calls of SendBatch, sizes and failures", () => {
  const { standIn } = useStandIn();

  it("splits a bulk call at 1 MB, and writes shared content once", async () => {
    const html = "é".repeat(100_000);
    const shared = await SendBatch({
      defaults: { html },
      messages: batchMessages(50),
    });
    const sharedCalls = standIn.count("SendBulkEmail");
    const own = await SendBatch({
      messages: batchMessages(20, (index) => ({ html: `${index}${html}` })),
    });

    assert.equal(shared.success, true);
    assert.equal(sharedCalls, 1);
    assert.equal(own.success, true);
    assert.ok(standIn.count("SendBulkEmail") > sharedCalls + 1);
    assert.ok(standIn.requests.every(({ bytes }) => bytes <= 1_000_000));
    assert.equal(standIn.account.delivered.length, 70);
  });

  it("counts the names of attachments in the 1 MB of a bulk call", async () => {
    const attachments = Array.from({ length: 400 }, (_, index) => ({
      filename: `${index}-${"n".repeat(200)}.txt`,
      contentType: "text/plain",
      content: Buffer.alloc(1800),
    }));
    const result = await SendBatch({
      defaults: { attachments },
      messages: batchMessages(4),
    });

    assert.equal(result.success, true);
    assert.equal(standIn.count("SendBulkEmail"), 0);
    assert.equal(standIn.count("SendEmail"), 4);
  });

  it("sends an email whose template data is over 262144 characters alone", async () => {
    const result = await SendBatch({
      messages: batchMessages(2, (index) => ({
        text: `${index}${"a".repeat(270_000)}`,
      })),
    });

    assert.equal(result.success, true);
    assert.equal(standIn.count("SendBulkEmail"), 0);
    assert.equal(standIn.count("SendEmail"), 2);
    assert.equal(standIn.account.delivered.length, 2);
  });

  it("keeps each failed entry of a bulk call under its own index", async () => {
    standIn.account.entryFailures.set(recipient(1), "MESSAGE_REJECTED");
    standIn.account.entryFailures.set(recipient(3), "TRANSIENT_FAILURE");
    const result = await SendBatch({ messages: batchMessages(5) });

    assert.equal(standIn.count("SendBulkEmail"), 1);
    assertInOrder(result, 5);
    assert.deepStrictEqual([result.successful, result.failed], [3, 2]);
    assertNotSent(result.responses[1], {
      code: "MESSAGE_REJECTED",
      retryable: false,
    });
    assertNotSent(result.responses[3], {
      code: "TRANSIENT_FAILURE",
      retryable: true,
    });
  });

  it("sends again only the entries SES throttled", async () => {
    standIn.account.entryFailures.set(recipient(2), "ACCOUNT_THROTTLED");
    const result = await SendBatch({ messages: batchMessages(4) });

    assert.equal(result.success, true);
    assert.deepStrictEqual(
      standIn.account.delivered.map(({ to }) => to[0]),
      [0, 1, 3, 2].map(recipient),
    );
  });

  it("downloads the attachments of the defaults once for the whole batch", async () => {
    let reads = 0;
    const attachment = {
      filename: "a.txt",
      get content() {
        reads += 1;
        return Buffer.from("a");
      },
    };
    const result = await SendBatch({
      defaults: { attachments: [attachment] },
      messages: batchMessages(120),
    });

    assert.equal(result.success, true);
    assert.equal(reads, 1);
    assert.ok(
      standIn.account.delivered.every(({ attachments }) => attachments[0]),
    );
  });
});
