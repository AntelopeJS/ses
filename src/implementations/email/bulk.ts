import type {
  Attachment as SesAttachment,
  SendBulkEmailCommandInput,
} from "@aws-sdk/client-sesv2";
import type { Attachment } from "@antelopejs/interface-email";

import { encodedSize } from "./attachments";
import {
  type LiteralContent,
  type LiteralEmail,
  toDestination,
} from "./message";
import { countRecipients } from "./recipients";

/** SES takes at most 1 MB of input JSON with an inline template. */
const MAX_BULK_BYTES = 1_000_000;

const MAX_TEMPLATE_DATA_LENGTH = 262_144;

const TEMPLATE_TAG = "{{";

const PARTS = ["subject", "html", "text"] as const;

type Part = (typeof PARTS)[number];

/** Emails that one `SendBulkEmail` call can hold together. */
interface BulkGroup {
  attachments: Attachment[] | undefined;
  emails: LiteralEmail[];
}

/** Text that holds a template tag would be substituted, so such an email is sent alone. */
function hasTemplateTag(content: LiteralContent): boolean {
  return PARTS.some((part) => content[part]?.includes(TEMPLATE_TAG));
}

/**
 * Groups emails by what a bulk request holds once: sender, reply-to, configuration set, tracking,
 * attachments, and which body parts exist. Attachments match when the emails share the same array, as
 * those from the batch defaults do.
 */
export function groupForBulk(emails: LiteralEmail[]): BulkGroup[] {
  const arrays = new Map<Attachment[] | undefined, number>();
  const groups = new Map<string, BulkGroup>();
  const alone: BulkGroup[] = [];

  for (const email of emails) {
    const { attachments, content, envelope } = email;
    if (hasTemplateTag(content)) {
      alone.push({ attachments, emails: [email] });
      continue;
    }
    const array = arrays.get(attachments) ?? arrays.size;
    arrays.set(attachments, array);
    const key = JSON.stringify([
      envelope,
      array,
      content.html !== undefined,
      content.text !== undefined,
    ]);
    const group = groups.get(key) ?? { attachments, emails: [] };
    group.emails.push(email);
    groups.set(key, group);
  }

  return [...groups.values(), ...alone];
}

/** Splits emails, in order, so that no part holds more than `limit` recipients unless it is a single email. */
export function splitByRecipients(
  emails: LiteralEmail[],
  limit: number,
): LiteralEmail[][] {
  const parts: LiteralEmail[][] = [];
  let part: LiteralEmail[] = [];
  let count = 0;
  for (const email of emails) {
    const recipients = countRecipients(email.entry.recipients);
    if (part.length > 0 && count + recipients > limit) {
      parts.push(part);
      part = [];
      count = 0;
    }
    part.push(email);
    count += recipients;
  }
  if (part.length > 0) {
    parts.push(part);
  }
  return parts;
}

/**
 * Emails as one `SendBulkEmail` request. A body part that is the same in all of them is written in the
 * template. One that differs becomes a tag that each entry fills.
 */
export function toSendBulkEmail(
  emails: [LiteralEmail, ...LiteralEmail[]],
  attachments: SesAttachment[],
): SendBulkEmailCommandInput {
  const [first] = emails;
  const varying = PARTS.filter((part) =>
    emails.some(({ content }) => content[part] !== first.content[part]),
  );
  const template = (part: Part) =>
    varying.includes(part) ? `{{${part}}}` : first.content[part];

  return {
    ...first.envelope,
    DefaultContent: {
      Template: {
        TemplateContent: {
          Subject: template("subject"),
          Html: template("html"),
          Text: template("text"),
        },
        TemplateData: "{}",
        Attachments: attachments,
      },
    },
    BulkEmailEntries: emails.map(({ entry, content }) => ({
      Destination: toDestination(entry.recipients),
      ReplacementHeaders: entry.headers,
      ReplacementTags: entry.tags,
      ReplacementEmailContent: {
        ReplacementTemplate: {
          ReplacementTemplateData: JSON.stringify(
            Object.fromEntries(varying.map((part) => [part, content[part]])),
          ),
        },
      },
    })),
  };
}

function fitsBulk(request: SendBulkEmailCommandInput): boolean {
  const template = request.DefaultContent?.Template;
  const attachments = encodedSize(template?.Attachments ?? []);
  const json = JSON.stringify({
    ...request,
    DefaultContent: template?.TemplateContent,
  });
  return (
    attachments + Buffer.byteLength(json) <= MAX_BULK_BYTES &&
    (request.BulkEmailEntries ?? []).every(
      ({ ReplacementEmailContent }) =>
        (ReplacementEmailContent?.ReplacementTemplate?.ReplacementTemplateData
          ?.length ?? 0) <= MAX_TEMPLATE_DATA_LENGTH,
    )
  );
}

/** Halves emails until each part fits the size limits of a bulk request. */
export function splitBySize(
  emails: LiteralEmail[],
  attachments: SesAttachment[],
): LiteralEmail[][] {
  const [first, ...rest] = emails;
  if (
    !first ||
    rest.length === 0 ||
    fitsBulk(toSendBulkEmail([first, ...rest], attachments))
  ) {
    return [emails];
  }
  const middle = Math.ceil(emails.length / 2);
  return [
    ...splitBySize(emails.slice(0, middle), attachments),
    ...splitBySize(emails.slice(middle), attachments),
  ];
}
