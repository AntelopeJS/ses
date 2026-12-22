import { type Guarded, isText, listOf, objectOf } from "./guards";

const isAttachment = objectOf(
  { FileName: isText, RawContent: isText },
  {
    ContentType: isText,
    ContentId: isText,
    ContentDisposition: isText,
    ContentTransferEncoding: isText,
  },
);

const isPair = objectOf({ Name: isText, Value: isText }, {});

const isDestination = objectOf(
  {},
  {
    ToAddresses: listOf(isText),
    CcAddresses: listOf(isText),
    BccAddresses: listOf(isText),
  },
);

const isTemplate = objectOf(
  {},
  {
    TemplateName: isText,
    TemplateContent: objectOf(
      {},
      { Subject: isText, Html: isText, Text: isText },
    ),
    TemplateData: isText,
    Headers: listOf(isPair),
    Attachments: listOf(isAttachment),
  },
);

const isContent = objectOf({ Data: isText }, { Charset: isText });

const isSimple = objectOf(
  {
    Subject: isContent,
    Body: objectOf({}, { Html: isContent, Text: isContent }),
  },
  { Headers: listOf(isPair), Attachments: listOf(isAttachment) },
);

const isBulkEntry = objectOf(
  { Destination: isDestination },
  {
    ReplacementHeaders: listOf(isPair),
    ReplacementTags: listOf(isPair),
    ReplacementEmailContent: objectOf(
      {},
      {
        ReplacementTemplate: objectOf({}, { ReplacementTemplateData: isText }),
      },
    ),
  },
);

const ENVELOPE = {
  FromEmailAddress: isText,
  ReplyToAddresses: listOf(isText),
  ConfigurationSetName: isText,
  ConfigurationOverrides: objectOf(
    {},
    {
      Tracking: objectOf(
        {},
        { OpenTrackingEnabled: isText, ClickTrackingEnabled: isText },
      ),
    },
  ),
};

/** The JSON of a `SendEmail` request, with the members this module sends. */
export const isSendEmail = objectOf(
  { Content: objectOf({}, { Simple: isSimple, Template: isTemplate }) },
  { ...ENVELOPE, Destination: isDestination, EmailTags: listOf(isPair) },
);

/** The JSON of a `SendBulkEmail` request, with the members this module sends. */
export const isSendBulkEmail = objectOf(
  {
    DefaultContent: objectOf({ Template: isTemplate }, {}),
    BulkEmailEntries: listOf(isBulkEntry),
  },
  ENVELOPE,
);

export type WireAttachment = Guarded<typeof isAttachment>;
export type WirePair = Guarded<typeof isPair>;
export type WireDestination = Guarded<typeof isDestination>;
export type WireTemplate = Guarded<typeof isTemplate>;
export type WireBulkEntry = Guarded<typeof isBulkEntry>;
export type WireSendEmail = Guarded<typeof isSendEmail>;
export type WireSendBulkEmail = Guarded<typeof isSendBulkEmail>;

/** An email as its recipients get it, whichever call sent it. */
export interface DeliveredEmail {
  messageId: string;
  operation: "SendEmail" | "SendBulkEmail";
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo: string[];
  subject: string;
  html: string | undefined;
  text: string | undefined;
  headers: Record<string, string>;
  tags: Record<string, string>;
  attachments: WireAttachment[];
  configurationSet: string | undefined;
  openTracking: string | undefined;
  clickTracking: string | undefined;
}
