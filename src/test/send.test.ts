import assert from "node:assert";
import { writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { type EmailParams, Send } from "@antelopejs/interface-email";

import { originOf } from "./stand-in/server";
import {
  IS_LIVE,
  SENDER,
  assertDelivered,
  assertNotSent,
  recipient,
  useSes,
} from "./support/ses";

const BINARY = Buffer.from([0, 255, 128, 13, 10, 200, 7, 61]);

const contents = {
  RawContent: BINARY.toString("base64"),
  ContentTransferEncoding: "BASE64",
  ContentDisposition: "ATTACHMENT",
  FileName: "file.bin",
  ContentType: "application/octet-stream",
};

const file = {
  filename: "file.bin",
  contentType: "application/octet-stream",
};

function email(overrides: Partial<EmailParams> = {}): EmailParams {
  return {
    to: recipient("send"),
    subject: "Hello",
    text: "Body",
    ...overrides,
  };
}

describe("Send", () => {
  const ses = useSes();

  it("sends text and html with the default sender", async () => {
    const response = await Send(
      email({ subject: "Zażółć {{name}}", html: "<p>{{name}} é</p>" }),
    );

    assertDelivered(ses, response, {
      from: SENDER,
      to: [recipient("send")],
      subject: "Zażółć {{name}}",
      html: "<p>{{name}} é</p>",
      text: "Body",
    });
  });

  it("sends to every kind of recipient, with several reply-to addresses", async () => {
    const response = await Send(
      email({
        to: [recipient("a"), { email: recipient("b"), name: 'Ann "B", C' }],
        cc: recipient("c"),
        bcc: [recipient("d")],
        replyTo: [SENDER, { email: SENDER, name: "Support" }],
      }),
    );

    assertDelivered(ses, response, {
      to: [recipient("a"), String.raw`"Ann \"B\", C" <${recipient("b")}>`],
      cc: [recipient("c")],
      bcc: [recipient("d")],
      replyTo: [SENDER, `"Support" <${SENDER}>`],
    });
  });

  it("writes a display name outside ASCII as encoded words of at most 75 characters", async () => {
    const name = "Équipe de réservation générale 日本語 du théâtre — été";
    const response = await Send(email({ from: { email: SENDER, name } }));

    assertDelivered(ses, response, {});
    if (IS_LIVE) {
      return;
    }
    const [sent] = ses.standIn.account.delivered;
    const words = sent?.from.replace(` <${SENDER}>`, "").split(" ") ?? [];
    const texts = words.map((word) =>
      Buffer.from(
        /^=\?UTF-8\?B\?(.*)\?=$/.exec(word)?.[1] ?? "",
        "base64",
      ).toString(),
    );
    assert.equal(texts.join(""), name);
    assert.ok(words.every((word) => word.length <= 75));
  });

  it("encodes a name outside ASCII that a string address carries", async () => {
    const encoded = `=?UTF-8?B?${Buffer.from('José "B"').toString("base64")}?=`;
    const response = await Send(
      email({
        from: String.raw`"José \"B\"" <${SENDER}>`,
        to: `José <${recipient("a")}>`,
        cc: `Ann <${recipient("c")}>`,
      }),
    );

    assertDelivered(ses, response, {
      from: `${encoded} <${SENDER}>`,
      to: [`=?UTF-8?B?Sm9zw6k=?= <${recipient("a")}>`],
      cc: [`Ann <${recipient("c")}>`],
    });
  });

  it("sends tags, metadata, priority, tracking and thread headers", async () => {
    const response = await Send(
      email({
        tags: ["welcome", "welcome"],
        metadata: { order_id: "12345" },
        priority: "high",
        tracking: { opens: true, clicks: false },
        inReplyTo: "<1@example.com>",
        references: ["<0@example.com>", "<1@example.com>"],
      }),
    );

    assertDelivered(ses, response, {
      tags: { welcome: "true", order_id: "12345" },
      headers: {
        "X-Priority": "1",
        Importance: "high",
        "In-Reply-To": "<1@example.com>",
        References: "<0@example.com> <1@example.com>",
      },
      openTracking: "ENABLED",
      clickTracking: "DISABLED",
    });
  });

  it("turns all tracking off with `disabled`, whatever else `tracking` says", async () => {
    const response = await Send(
      email({ tracking: { disabled: true, opens: true } }),
    );

    assertDelivered(ses, response, {
      openTracking: "DISABLED",
      clickTracking: "DISABLED",
    });
  });
});

describe("Send with attachments", () => {
  const ses = useSes();
  let files: Server;
  let url: string;

  before(async () => {
    files = createServer((request, response) => {
      if (request.url === "/moved.bin") {
        response.writeHead(302, { location: "/file.bin" }).end();
        return;
      }
      const status = /^\/status\/(\d+)$/.exec(request.url ?? "")?.[1];
      response.statusCode =
        request.url === "/file.bin" ? 200 : Number(status ?? 404);
      response.end(BINARY);
    });
    await new Promise<void>((resolve) => {
      files.listen(0, "127.0.0.1", resolve);
    });
    url = originOf(files);
  });

  after(() => {
    files.close();
  });

  it("sends the bytes of a buffer, a base64 string, a path and a URL unchanged", async () => {
    const onDisk = path.join(tmpdir(), `ses-attachment-${process.pid}.bin`);
    await writeFile(onDisk, BINARY);

    const response = await Send(
      email({
        attachments: [
          { ...file, content: BINARY },
          { ...file, content: BINARY.toString("base64"), encoding: "base64" },
          { ...file, path: onDisk },
          { ...file, url: `${url}/file.bin` },
        ],
      }),
    );

    assertDelivered(ses, response, {
      attachments: [contents, contents, contents, contents],
    });
  });

  it("reads an attachment from the source it holds, whatever other source it leaves undefined", async () => {
    const unset = { path: undefined, url: undefined };
    const response = await Send(
      email({
        attachments: [
          { ...file, ...unset, content: BINARY, encoding: undefined },
          {
            ...file,
            ...unset,
            content: BINARY.toString("base64"),
            encoding: "base64",
          },
          { ...file, path: undefined, url: `${url}/file.bin` },
        ],
      }),
    );

    assertDelivered(ses, response, {
      attachments: [contents, contents, contents],
    });
  });

  it("sends an attachment with a cid inline", async () => {
    const response = await Send(
      email({
        html: '<img src="cid:logo">',
        attachments: [{ filename: "logo.png", content: BINARY, cid: "logo" }],
      }),
    );

    assertDelivered(ses, response, {
      attachments: [
        {
          FileName: "logo.png",
          RawContent: BINARY.toString("base64"),
          ContentId: "logo",
          ContentDisposition: "INLINE",
          ContentTransferEncoding: "BASE64",
        },
      ],
    });
  });

  it("refuses the email when an attachment cannot be read, instead of sending it without", async () => {
    const unreadable: [EmailParams["attachments"], boolean][] = [
      [[{ ...file, path: "/missing/file.bin" }], false],
      [[{ ...file, url: `${url}/other` }], false],
      [[{ ...file, url: `${url}/moved.bin` }], false],
      [[{ ...file, url: "http://127.0.0.1:1/file.bin" }], true],
      [[{ ...file, url: `${url}/status/408` }], true],
      [[{ ...file, url: `${url}/status/429` }], true],
      [[{ ...file, url: `${url}/status/503` }], true],
      [[{ ...file, url: "not a url" }], false],
      [[{ ...file, url: "ftp://127.0.0.1/file.bin" }], false],
      [[{ ...file, content: "not base64!", encoding: "base64" }], false],
    ];

    for (const [attachments, retryable] of unreadable) {
      const response = await Send(email({ attachments }));

      assertNotSent(response, {
        code: "ATTACHMENT_FAILED",
        field: "attachments",
        retryable,
      });
    }
    assert.equal(ses.standIn.requests.length, 0);
  });

  it("refuses attachments over what SES takes, before it sends them", async () => {
    const half = { filename: "half.bin", content: Buffer.alloc(16_000_000) };
    const response = await Send(email({ attachments: [half, half] }));

    assertNotSent(response, {
      code: "EMAIL_TOO_LARGE",
      field: "attachments",
      retryable: false,
    });
    assert.equal(ses.standIn.requests.length, 0);
  });
});

describe("Send refuses what SES cannot honour", () => {
  const ses = useSes();
  const cases: [string, string, Partial<EmailParams>][] = [
    ["schedule", "UNSUPPORTED_OPTION", { schedule: { sendAt: new Date() } }],
    ["messageId", "UNSUPPORTED_OPTION", { messageId: "<1@example.com>" }],
    [
      "tracking.trackingDomain",
      "UNSUPPORTED_OPTION",
      { tracking: { trackingDomain: "track.example.com" } },
    ],
    [
      "providerOptions.tenant",
      "UNSUPPORTED_OPTION",
      { providerOptions: { tenant: "a" } },
    ],
    ["tags", "INVALID_OPTION", { tags: ["two words"] }],
    ["metadata", "INVALID_OPTION", { metadata: { email: "a@example.com" } }],
    ["metadata", "INVALID_OPTION", { tags: ["a"], metadata: { a: "b" } }],
    [
      "references",
      "INVALID_OPTION",
      {
        references: Array.from({ length: 60 }, (_, i) => `<${i}@example.com>`),
      },
    ],
    [
      "inReplyTo",
      "INVALID_OPTION",
      { inReplyTo: "<1@example.com>\r\nBcc: x@example.com" },
    ],
    ["html", "MISSING_CONTENT", { text: undefined }],
    ["to", "MISSING_RECIPIENT", { to: [] }],
    ["to", "INVALID_ADDRESS", { to: `${recipient("a")}, ${recipient("b")}` }],
    [
      "cc",
      "INVALID_ADDRESS",
      { cc: `Ann <${recipient("a")}>, Bob <${recipient("b")}>` },
    ],
    [
      "bcc",
      "INVALID_ADDRESS",
      {
        bcc: { email: `${recipient("a")}>, <${recipient("b")}`, name: "Ann" },
      },
    ],
    ["replyTo", "INVALID_ADDRESS", { replyTo: [`${SENDER};${SENDER}`] }],
    ["from", "INVALID_ADDRESS", { from: `Ann\r\nB <${SENDER}>` }],
    [
      "to",
      "TOO_MANY_RECIPIENTS",
      { cc: Array.from({ length: 50 }, (_, i) => recipient(i)) },
    ],
  ];

  for (const [field, code, overrides] of cases) {
    it(`names ${field} in a ${code} error and sends nothing`, async () => {
      const response = await Send(email(overrides));

      assertNotSent(response, { code, field, retryable: false });
      assert.equal(ses.standIn.requests.length, 0);
    });
  }

  it("needs a sender, from the email or the configuration", async () => {
    ses.configure({ defaultSender: undefined });
    const response = await Send(email());

    assertNotSent(response, {
      code: "MISSING_SENDER",
      field: "from",
      retryable: false,
    });
  });
});

describe("Send with a configured module", () => {
  const ses = useSes();

  it("filters recipients through the whitelist and skips an email left without any", async () => {
    ses.configure({ emailWhitelist: [String.raw`^success\+ok`] });

    const kept = await Send(
      email({ to: [recipient("ok"), recipient("no")], cc: recipient("no") }),
    );
    const skipped = await Send(email({ to: recipient("no") }));

    assertDelivered(ses, kept, { to: [recipient("ok")], cc: [] });
    assert.equal(skipped.success, true);
    assert.equal(skipped.messageId, undefined);
  });

  it("tests the whitelist on the one address of an entry, not on its name", async () => {
    ses.configure({ emailWhitelist: [String.raw`\+ok@simulator`] });
    const allowed = `Ann <${recipient("ok")}>`;

    const packed = await Send(
      email({ to: `${recipient("no")}, ${recipient("ok")}` }),
    );
    const misnamed = await Send(
      email({ to: `${recipient("ok")} <${recipient("no")}>` }),
    );
    const requests = ses.standIn.requests.length;
    const kept = await Send(email({ to: allowed }));

    assertNotSent(packed, {
      code: "INVALID_ADDRESS",
      field: "to",
      retryable: false,
    });
    assert.equal(misnamed.messageId, undefined);
    assert.equal(requests, 0);
    assertDelivered(ses, kept, { to: [allowed] });
  });

  it("reports an invalid key as a refusal that no retry fixes", async () => {
    ses.configure({
      region: "eu-west-1",
      credentials: { accessKeyId: "AKIAUNKNOWN", secretAccessKey: "x" },
    });
    const response = await Send(email());

    assertNotSent(response, {
      code: "UnrecognizedClientException",
      retryable: false,
    });
  });

  it("reports an address SES refuses under SES's own error", async () => {
    const response = await Send(email({ to: "not-an-address" }));

    assertNotSent(response, { code: "BadRequestException", retryable: false });
  });
});
