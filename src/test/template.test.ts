import assert from "node:assert";
import {
  GetCapabilities,
  SendTemplate,
  type TemplateEmailParams,
} from "@antelopejs/interface-email";

import {
  IS_LIVE,
  assertDelivered,
  assertNotSent,
  recipient,
  useSes,
} from "./support/ses";

const TEMPLATE = process.env.SES_TEST_TEMPLATE ?? "welcome";

describe("SendTemplate", () => {
  const ses = useSes();

  beforeEach(() => {
    ses.standIn.account.templates.set(TEMPLATE, {
      Subject: "Hi {{name}}",
      Html: "<p>Welcome {{name}}</p>",
    });
  });

  it("renders an inline html template, and leaves unknown placeholders as written", async () => {
    const response = await SendTemplate({
      to: recipient("inline"),
      subject: "Hi",
      template: { type: "html", content: "<p>{{ name }} {{other}}</p>" },
      variables: { name: "Ada" },
      tracking: { clicks: false },
      tags: ["inline"],
    });

    assertDelivered(ses, response, {
      subject: "Hi",
      html: "<p>Ada {{other}}</p>",
      text: undefined,
      clickTracking: "DISABLED",
      tags: { inline: "true" },
    });
  });

  it("renders an inline text template", async () => {
    const response = await SendTemplate({
      to: recipient("inline"),
      subject: "Hi",
      template: { type: "text", content: "Hi {{name}}" },
      variables: { name: "Ada" },
    });

    assertDelivered(ses, response, { html: undefined, text: "Hi Ada" });
  });

  it("renders an inline template that holds an id left undefined", async () => {
    const template = { id: undefined, type: "text", content: "Hi" } as const;
    const response = await SendTemplate({
      to: recipient("inline"),
      subject: "Hi",
      template,
    });

    assertDelivered(ses, response, { subject: "Hi", text: "Hi" });
  });

  it("sends a hosted template by name, with its variables and the email's options", async function sendHosted() {
    if (IS_LIVE && process.env.SES_TEST_TEMPLATE === undefined) {
      this.skip();
    }
    const response = await SendTemplate({
      to: recipient("hosted"),
      template: { id: TEMPLATE },
      variables: { name: "Ada" },
      metadata: { order: "1" },
      priority: "low",
      attachments: [{ filename: "a.txt", content: Buffer.from("a") }],
    });

    assertDelivered(ses, response, {
      subject: "Hi Ada",
      html: "<p>Welcome Ada</p>",
      tags: { order: "1" },
      headers: { "X-Priority": "5", Importance: "low" },
      attachments: [
        {
          FileName: "a.txt",
          RawContent: Buffer.from("a").toString("base64"),
          ContentDisposition: "ATTACHMENT",
          ContentTransferEncoding: "BASE64",
        },
      ],
    });
  });

  it("reports a hosted template the account does not have", async () => {
    const response = await SendTemplate({
      to: recipient("hosted"),
      template: { id: "no-such-template" },
    });

    assertNotSent(response, { code: "NotFoundException", retryable: false });
  });

  const hosted = { id: TEMPLATE };
  const refusals: [string, Partial<TemplateEmailParams>][] = [
    ["recipientVariables", { recipientVariables: { "a@example.com": {} } }],
    ["template.version", { template: { ...hosted, version: "2" } }],
    ["subject", { subject: "Another subject" }],
    ["schedule", { schedule: { sendAt: "2030-01-01T00:00:00Z" } }],
  ];
  for (const [field, overrides] of refusals) {
    it(`refuses ${field}, which a hosted template cannot take`, async () => {
      const response = await SendTemplate({
        to: recipient("hosted"),
        template: hosted,
        ...overrides,
      });

      assertNotSent(response, {
        code: "UNSUPPORTED_OPTION",
        field,
        retryable: false,
      });
    });
  }

  it("refuses an inline template without a subject", async () => {
    const response = await SendTemplate({
      to: recipient("inline"),
      template: { type: "text", content: "Hi" },
    });

    assertNotSent(response, {
      code: "MISSING_SUBJECT",
      field: "subject",
      retryable: false,
    });
  });
});

describe("GetCapabilities", () => {
  it("claims every feature the other suites show working, and no scheduling", async () => {
    assert.deepStrictEqual(await GetCapabilities(), {
      name: "ses",
      maxRecipients: 50,
      maxEmailSize: 40_000_000,
      features: {
        batch: true,
        templates: true,
        providerTemplates: true,
        scheduling: false,
        openTracking: true,
        clickTracking: true,
        inlineAttachments: true,
        tags: true,
        metadata: true,
        priority: true,
      },
    });
  });
});
