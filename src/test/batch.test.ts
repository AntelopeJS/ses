import assert from "node:assert";
import { SendBatch } from "@antelopejs/interface-email";

import {
  IS_LIVE,
  assertDelivered,
  assertInOrder,
  assertNotSent,
  batchMessages,
  recipient,
  useSes,
} from "./support/ses";

describe("SendBatch", () => {
  const ses = useSes();

  it("delivers each message its own content, on top of the defaults", async () => {
    const result = await SendBatch({
      defaults: { html: "<p>Shared</p>", tags: ["news"], priority: "low" },
      messages: batchMessages(3, (index) =>
        index === 1 ? { html: "<p>Own {name}</p>", metadata: { n: "1" } } : {},
      ),
    });

    assert.equal(result.success, true);
    assert.deepStrictEqual(
      [result.total, result.successful, result.failed],
      [3, 3, 0],
    );
    assertInOrder(result, 3);
    for (const [index, response] of result.responses.entries()) {
      assertDelivered(ses, response, {
        to: [recipient(index)],
        subject: `Subject ${index}`,
        text: `Text ${index}`,
        html: index === 1 ? "<p>Own {name}</p>" : "<p>Shared</p>",
        tags: index === 1 ? { news: "true", n: "1" } : { news: "true" },
        headers: { "X-Priority": "5", Importance: "low" },
      });
    }
  });

  it("keeps a default when the message holds the field as undefined", async () => {
    const result = await SendBatch({
      defaults: { bcc: recipient("audit"), tracking: { disabled: true } },
      messages: batchMessages(1, () => ({
        bcc: undefined,
        tracking: undefined,
      })),
    });

    assertDelivered(ses, result.responses[0], {
      bcc: [recipient("audit")],
      openTracking: "DISABLED",
      clickTracking: "DISABLED",
    });
  });

  it("fails only the messages at fault, each under its own index", async () => {
    const result = await SendBatch({
      messages: batchMessages(5, (index) => {
        if (index === 1) {
          return { schedule: { sendAt: new Date() } };
        }
        return index === 3 ? { to: "not-an-address" } : {};
      }),
    });

    assert.equal(result.success, false);
    assert.deepStrictEqual(
      [result.total, result.successful, result.failed],
      [5, 3, 2],
    );
    assert.deepStrictEqual(
      result.responses.map(({ index, success }) => [index, success]),
      [
        [0, true],
        [1, false],
        [2, true],
        [3, false],
        [4, true],
      ],
    );
    assertNotSent(result.responses[1], {
      code: "UNSUPPORTED_OPTION",
      field: "schedule",
      retryable: false,
    });
    assert.equal(result.responses[3]?.recipient, "not-an-address");
    assertDelivered(ses, result.responses[4], {});
  });

  it("refuses a message without a subject, instead of queuing one SES cannot render", async () => {
    const result = await SendBatch({
      messages: batchMessages(3, (index) =>
        index === 1 ? { subject: undefined } : {},
      ),
    });

    assert.deepStrictEqual([result.successful, result.failed], [2, 1]);
    assertNotSent(result.responses[1], {
      code: "MISSING_SUBJECT",
      field: "subject",
      retryable: false,
    });
  });

  it("stops at the first failure when continueOnError is false, and sends nothing after it", async () => {
    const result = await SendBatch({
      continueOnError: false,
      messages: batchMessages(4, (index) =>
        index === 1 ? { to: "not an address" } : {},
      ),
    });

    assert.equal(result.success, false);
    assert.deepStrictEqual(
      [result.total, result.successful, result.failed],
      [4, 1, 1],
    );
    assert.deepStrictEqual(
      result.responses.map(({ index, success }) => [index, success]),
      [
        [0, true],
        [1, false],
      ],
    );
    if (!IS_LIVE) {
      assert.equal(ses.standIn.account.delivered.length, 1);
    }
  });

  it("answers an empty batch with an empty result", async () => {
    assert.deepStrictEqual(await SendBatch({ messages: [] }), {
      success: true,
      total: 0,
      successful: 0,
      failed: 0,
      responses: [],
    });
  });
});
