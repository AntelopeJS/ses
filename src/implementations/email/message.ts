import type {
  Attachment as SesAttachment,
  ConfigurationOverrides,
  MessageHeader,
  MessageTag,
  SendEmailCommandInput,
} from "@aws-sdk/client-sesv2";
import type {
  Attachment,
  EmailParams,
  TemplateEmailParams,
} from "@antelopejs/interface-email";

import {
  readConfigurationSetName,
  refuseMessageId,
  refuseSchedule,
  toHeaders,
  toMessageTags,
  toOverrides,
} from "./options";
import { RefusedEmail } from "./outcome";
import {
  type Recipients,
  countRecipients,
  formatAddresses,
  resolveRecipients,
  resolveSender,
} from "./recipients";
import { getRuntime } from "./runtime";

const CHARSET = "UTF-8";

/** What `SendBulkEmail` holds once per request, for all its entries. */
interface Envelope {
  FromEmailAddress: string;
  ReplyToAddresses: string[] | undefined;
  ConfigurationSetName: string | undefined;
  ConfigurationOverrides: ConfigurationOverrides | undefined;
}

/** What `SendBulkEmail` holds per entry. */
interface Entry {
  recipients: Recipients;
  headers: MessageHeader[];
  tags: MessageTag[];
}

/** The parts of a message body, `undefined` when the email has none. */
export interface LiteralContent {
  subject: string;
  html: string | undefined;
  text: string | undefined;
}

/** Everything of an email that is checked before any call. Its attachments are still to load. */
interface CheckedEnvelope {
  envelope: Envelope;
  entry: Entry;
  attachments: Attachment[] | undefined;
}

export interface LiteralEmail extends CheckedEnvelope {
  content: LiteralContent;
}

export interface TemplatedEmail extends CheckedEnvelope {
  template: { name: string; data: string };
}

/** The options `EmailParams` and `TemplateEmailParams` share. */
type SharedParams = Omit<EmailParams, "subject" | "text" | "html">;

/** Checks what every email holds, or returns `null` when the whitelist filters out its recipients. */
function checkEnvelope(params: SharedParams): CheckedEnvelope | null {
  refuseSchedule(params.schedule);
  refuseMessageId(params.messageId);
  const envelope: Envelope = {
    FromEmailAddress: resolveSender(params.from),
    ReplyToAddresses: params.replyTo
      ? formatAddresses(params.replyTo)
      : undefined,
    ConfigurationSetName:
      readConfigurationSetName(params.providerOptions) ??
      getRuntime().config.configurationSetName,
    ConfigurationOverrides: toOverrides(params.tracking),
  };
  const headers = toHeaders(params);
  const tags = toMessageTags(params);
  const recipients = resolveRecipients(params);
  return (
    recipients && {
      envelope,
      entry: { recipients, headers, tags },
      attachments: params.attachments,
    }
  );
}

export function prepareEmail(params: EmailParams): LiteralEmail | null {
  if (!params.html && !params.text) {
    throw new RefusedEmail(
      "MISSING_CONTENT",
      "The email has neither text nor html",
      { field: "html" },
    );
  }
  const checked = checkEnvelope(params);
  return (
    checked && {
      ...checked,
      content: {
        subject: params.subject,
        html: params.html || undefined,
        text: params.text || undefined,
      },
    }
  );
}

export function prepareTemplatedEmail(
  params: Omit<TemplateEmailParams, "template" | "subject">,
  name: string,
): TemplatedEmail | null {
  const checked = checkEnvelope(params);
  return (
    checked && {
      ...checked,
      template: { name, data: JSON.stringify(params.variables ?? {}) },
    }
  );
}

export function recipientCount(emails: CheckedEnvelope[]): number {
  return emails.reduce(
    (count, { entry }) => count + countRecipients(entry.recipients),
    0,
  );
}

export function toDestination({ to, cc, bcc }: Recipients) {
  return { ToAddresses: to, CcAddresses: cc, BccAddresses: bcc };
}

function toBody(data: string | undefined) {
  return data === undefined ? undefined : { Data: data, Charset: CHARSET };
}

/** One email as a `SendEmail` request. */
export function toSendEmail(
  email: LiteralEmail | TemplatedEmail,
  attachments: SesAttachment[],
): SendEmailCommandInput {
  const { envelope, entry } = email;
  const extras = { Headers: entry.headers, Attachments: attachments };
  return {
    ...envelope,
    Destination: toDestination(entry.recipients),
    EmailTags: entry.tags,
    Content:
      "template" in email
        ? {
            Template: {
              TemplateName: email.template.name,
              TemplateData: email.template.data,
              ...extras,
            },
          }
        : {
            Simple: {
              Subject: toBody(email.content.subject),
              Body: {
                Html: toBody(email.content.html),
                Text: toBody(email.content.text),
              },
              ...extras,
            },
          },
  };
}
