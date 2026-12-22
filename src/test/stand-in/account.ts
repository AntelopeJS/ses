import { randomUUID } from "node:crypto";

import {
  ApiError,
  badRequest,
  checkAddress,
  checkAttachments,
  checkHeaders,
  checkInlineTemplate,
  checkRecipientCount,
  checkTags,
  recipientsOf,
  render,
} from "./rules";
import { isTextRecord } from "./guards";
import type {
  DeliveredEmail,
  WireAttachment,
  WireBulkEntry,
  WireDestination,
  WirePair,
  WireSendBulkEmail,
  WireSendEmail,
  WireTemplate,
} from "./wire";

export const ACCESS_KEY_ID = "AKIDEXAMPLE";

/** SES allows short bursts over the rate, so a second is counted a little short. */
const RATE_WINDOW_MS = 900;

interface Content {
  subject: string;
  html: string | undefined;
  text: string | undefined;
}

interface Parts {
  operation: DeliveredEmail["operation"];
  destination: WireDestination | undefined;
  content: Content;
  headers: WirePair[];
  tags: WirePair[];
  attachments: WireAttachment[];
}

type StoredTemplate = NonNullable<WireTemplate["TemplateContent"]>;

function toRecord(pairs: WirePair[]): Record<string, string> {
  return Object.fromEntries(pairs.map(({ Name, Value }) => [Name, Value]));
}

function readData(json = "{}"): Map<string, string> {
  const data: unknown = JSON.parse(json);
  if (!isTextRecord(data)) {
    throw badRequest("TemplateData is not an object of strings");
  }
  return new Map(Object.entries(data));
}

function renderAll(
  template: StoredTemplate,
  data: Map<string, string>,
): Content | null {
  const subject = render(template.Subject, data);
  const html = render(template.Html, data);
  const text = render(template.Text, data);
  return subject === null || html === null || text === null
    ? null
    : { subject: subject ?? "", html, text };
}

/** One SES account in one Region: its rate, its templates, and the emails it delivered. */
export class StandInAccount {
  accessKeyId = ACCESS_KEY_ID;
  maxSendRate = 1_000_000;
  /** Whether a send over the rate is throttled. */
  enforcesRate = true;
  /** Whether the key may call `GetAccount`. */
  isReadable = true;
  readonly templates = new Map<string, StoredTemplate>();
  readonly delivered: DeliveredEmail[] = [];
  /** Statuses that entries to these recipients get in a bulk call, each used once. */
  readonly entryFailures = new Map<string, string>();
  private sent: { at: number; recipients: number }[] = [];

  reset(): void {
    this.maxSendRate = 1_000_000;
    this.enforcesRate = true;
    this.isReadable = true;
    this.templates.clear();
    this.delivered.length = 0;
    this.entryFailures.clear();
    this.sent = [];
  }

  describe() {
    if (!this.isReadable) {
      throw new ApiError(
        403,
        "AccessDeniedException",
        "User is not authorized to perform: ses:GetAccount",
      );
    }
    return {
      ProductionAccessEnabled: true,
      SendingEnabled: true,
      SendQuota: {
        Max24HourSend: -1,
        MaxSendRate: this.maxSendRate,
        SentLast24Hours: 0,
      },
    };
  }

  sendEmail(input: WireSendEmail, bytes: number, at: number) {
    const { Destination: destination, EmailTags: tags = [] } = input;
    const recipients = recipientsOf(destination);
    const { Headers: headers = [], Attachments: attachments = [] } =
      input.Content.Simple ?? input.Content.Template ?? {};
    checkRecipientCount(recipients.length);
    [input.FromEmailAddress ?? "", ...recipients].forEach(checkAddress);
    checkTags(tags);
    checkHeaders(headers);
    checkAttachments(attachments);
    const content = this.readContent(input.Content, bytes);
    if (!this.takeRate(recipients.length, at)) {
      throw new ApiError(
        429,
        "TooManyRequestsException",
        "Maximum sending rate exceeded.",
      );
    }

    const messageId = randomUUID();
    if (content) {
      this.deliver(messageId, input, {
        operation: "SendEmail",
        destination,
        content,
        headers,
        tags,
        attachments,
      });
    }
    return { body: { MessageId: messageId }, recipients: recipients.length };
  }

  sendBulkEmail(input: WireSendBulkEmail, bytes: number, at: number) {
    const entries = input.BulkEmailEntries;
    const template = input.DefaultContent.Template;
    const recipients = entries.flatMap((entry) =>
      recipientsOf(entry.Destination),
    );
    checkRecipientCount(recipients.length);
    [input.FromEmailAddress ?? "", ...recipients].forEach(checkAddress);
    checkAttachments(template.Attachments);
    for (const entry of entries) {
      checkTags(entry.ReplacementTags);
      checkHeaders(entry.ReplacementHeaders);
    }
    checkInlineTemplate(template, bytes, [
      template.TemplateData ?? "",
      ...entries.map(replacementData),
    ]);
    const results = entries.map((entry) =>
      this.sendEntry(input, template, entry, at),
    );
    return {
      body: { BulkEmailEntryResults: results },
      recipients: recipients.length,
    };
  }

  private sendEntry(
    input: WireSendBulkEmail,
    template: WireTemplate,
    entry: WireBulkEntry,
    at: number,
  ) {
    const recipients = recipientsOf(entry.Destination);
    const scripted = recipients.find((email) => this.entryFailures.has(email));
    if (scripted !== undefined) {
      const status = this.entryFailures.get(scripted);
      this.entryFailures.delete(scripted);
      return { Status: status, Error: `${scripted} was given ${status}` };
    }
    const stored = this.findTemplate(template);
    if (!stored) {
      return { Status: "TEMPLATE_NOT_FOUND", Error: "Template not found" };
    }
    if (!this.takeRate(recipients.length, at)) {
      return {
        Status: "ACCOUNT_THROTTLED",
        Error: "Maximum sending rate exceeded.",
      };
    }

    const own = replacementData(entry);
    const content = renderAll(
      stored,
      readData(own === "{}" ? template.TemplateData : own),
    );
    const messageId = randomUUID();
    if (content) {
      this.deliver(messageId, input, {
        operation: "SendBulkEmail",
        destination: entry.Destination,
        content,
        headers: [
          ...(template.Headers ?? []),
          ...(entry.ReplacementHeaders ?? []),
        ],
        tags: entry.ReplacementTags ?? [],
        attachments: template.Attachments ?? [],
      });
    }
    return { Status: "SUCCESS", MessageId: messageId };
  }

  /** The rendered body, or `null` when SES accepts the email and then fails to render it. */
  private readContent(
    { Simple: simple, Template: template }: WireSendEmail["Content"],
    bytes: number,
  ): Content | null {
    if (simple) {
      const { Html: html, Text: text } = simple.Body;
      if (!html && !text) {
        throw badRequest("The message has no body");
      }
      return {
        subject: simple.Subject.Data,
        html: html?.Data,
        text: text?.Data,
      };
    }
    if (!template) {
      throw badRequest("The message has no content");
    }
    checkInlineTemplate(template, bytes, [template.TemplateData ?? ""]);
    const stored = this.findTemplate(template);
    if (!stored) {
      throw new ApiError(
        404,
        "NotFoundException",
        `Template ${template.TemplateName} does not exist.`,
      );
    }
    return renderAll(stored, readData(template.TemplateData));
  }

  private findTemplate(template: WireTemplate): StoredTemplate | undefined {
    return (
      template.TemplateContent ??
      this.templates.get(template.TemplateName ?? "")
    );
  }

  private takeRate(recipients: number, at: number): boolean {
    if (!this.enforcesRate) {
      return true;
    }
    this.sent = this.sent.filter((send) => send.at > at - RATE_WINDOW_MS);
    const used = this.sent.reduce((sum, send) => sum + send.recipients, 0);
    if (used > 0 && used + recipients > this.maxSendRate) {
      return false;
    }
    this.sent.push({ at, recipients });
    return true;
  }

  private deliver(
    messageId: string,
    input: WireSendEmail | WireSendBulkEmail,
    parts: Parts,
  ): void {
    const tracking = input.ConfigurationOverrides?.Tracking;
    this.delivered.push({
      messageId,
      operation: parts.operation,
      from: input.FromEmailAddress ?? "",
      to: parts.destination?.ToAddresses ?? [],
      cc: parts.destination?.CcAddresses ?? [],
      bcc: parts.destination?.BccAddresses ?? [],
      replyTo: input.ReplyToAddresses ?? [],
      ...parts.content,
      headers: toRecord(parts.headers),
      tags: toRecord(parts.tags),
      attachments: parts.attachments,
      configurationSet: input.ConfigurationSetName,
      openTracking: tracking?.OpenTrackingEnabled,
      clickTracking: tracking?.ClickTrackingEnabled,
    });
  }
}

function replacementData(entry: WireBulkEntry): string {
  return (
    entry.ReplacementEmailContent?.ReplacementTemplate
      ?.ReplacementTemplateData ?? "{}"
  );
}
