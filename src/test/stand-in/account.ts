import { randomUUID } from "node:crypto";

import {
  ApiError,
  badRequest,
  checkAddress,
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
): Content {
  return {
    subject: render(template.Subject, data) ?? "",
    html: render(template.Html, data),
    text: render(template.Text, data),
  };
}

export class StandInAccount {
  maxSendRate = 1_000_000;
  isReadable = true;
  readonly templates = new Map<string, StoredTemplate>();
  readonly delivered: DeliveredEmail[] = [];
  readonly entryFailures = new Map<string, string>();

  reset(): void {
    this.maxSendRate = 1_000_000;
    this.isReadable = true;
    this.templates.clear();
    this.delivered.length = 0;
    this.entryFailures.clear();
  }

  describe() {
    if (!this.isReadable) {
      throw new ApiError(
        403,
        "AccessDeniedException",
        "User is not authorized to perform: ses:GetAccount",
      );
    }
    return { SendQuota: { MaxSendRate: this.maxSendRate } };
  }

  sendEmail(input: WireSendEmail) {
    const { Destination: destination, EmailTags: tags = [] } = input;
    const recipients = recipientsOf(destination);
    const { Headers: headers = [], Attachments: attachments = [] } =
      input.Content.Simple ?? input.Content.Template ?? {};
    [input.FromEmailAddress ?? "", ...recipients].forEach(checkAddress);
    const content = this.readContent(input.Content);

    const messageId = randomUUID();
    this.deliver(messageId, input, {
      operation: "SendEmail",
      destination,
      content,
      headers,
      tags,
      attachments,
    });
    return { body: { MessageId: messageId }, recipients: recipients.length };
  }

  sendBulkEmail(input: WireSendBulkEmail) {
    const entries = input.BulkEmailEntries;
    const template = input.DefaultContent.Template;
    const recipients = entries.flatMap((entry) =>
      recipientsOf(entry.Destination),
    );
    [input.FromEmailAddress ?? "", ...recipients].forEach(checkAddress);
    const results = entries.map((entry) =>
      this.sendEntry(input, template, entry),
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

    const own = replacementData(entry);
    const content = renderAll(
      stored,
      readData(own === "{}" ? template.TemplateData : own),
    );
    const messageId = randomUUID();
    this.deliver(messageId, input, {
      operation: "SendBulkEmail",
      destination: entry.Destination,
      content,
      headers: entry.ReplacementHeaders ?? [],
      tags: entry.ReplacementTags ?? [],
      attachments: template.Attachments ?? [],
    });
    return { Status: "SUCCESS", MessageId: messageId };
  }

  private readContent({
    Simple: simple,
    Template: template,
  }: WireSendEmail["Content"]): Content {
    if (simple) {
      const { Html: html, Text: text } = simple.Body;
      return {
        subject: simple.Subject.Data,
        html: html?.Data,
        text: text?.Data,
      };
    }
    if (!template) {
      throw badRequest("The message has no content");
    }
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
