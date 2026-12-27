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

const MAX_BULK_BYTES = 1_000_000;

const MAX_TEMPLATE_DATA_LENGTH = 262_144;

const TEMPLATE_TAG = "{{";

/** Half of a surrogate pair, such as an emoji cut by `slice()`. UTF-8 cannot hold it. */
const LONE_SURROGATE = /\p{Surrogate}/u;

const PARTS = ["subject", "html", "text"] as const;

type Part = (typeof PARTS)[number];

interface BulkGroup {
  attachments: Attachment[] | undefined;
  emails: LiteralEmail[];
}

/**
 * SES would substitute text that holds a template tag, and may refuse a whole call for text that holds half a
 * character, so such an email is sent alone.
 */
function goesAlone(content: LiteralContent): boolean {
  return PARTS.some((part) => {
    const text = content[part] ?? "";
    return text.includes(TEMPLATE_TAG) || LONE_SURROGATE.test(text);
  });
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
    if (goesAlone(content)) {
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
  const attachments = template?.Attachments ?? [];
  const json = JSON.stringify({
    ...request,
    DefaultContent: {
      Template: {
        ...template,
        Attachments: attachments.map((attachment) => ({
          ...attachment,
          RawContent: "",
        })),
      },
    },
  });
  return (
    encodedSize(attachments) + Buffer.byteLength(json) <= MAX_BULK_BYTES &&
    (request.BulkEmailEntries ?? []).every(
      ({ ReplacementEmailContent }) =>
        (ReplacementEmailContent?.ReplacementTemplate?.ReplacementTemplateData
          ?.length ?? 0) <= MAX_TEMPLATE_DATA_LENGTH,
    )
  );
}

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
