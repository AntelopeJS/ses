import type {
  ConfigurationOverrides,
  MessageHeader,
  MessageTag,
} from "@aws-sdk/client-sesv2";
import type {
  EmailParams,
  EmailPriority,
  JsonObject,
  JsonValue,
  ScheduleOptions,
  TrackingOptions,
} from "@antelopejs/interface-email";

import { RefusedEmail } from "./outcome";

const TAG_TEXT = /^[\w-]{1,256}$/;

const PRINTABLE_ASCII = /^[ -~]+$/;

/** SES limits the combined length of a header's name and value. */
const MAX_HEADER_LENGTH = 996;

const PRIORITY_HEADERS: Record<EmailPriority, MessageHeader[]> = {
  high: [
    { Name: "X-Priority", Value: "1" },
    { Name: "Importance", Value: "high" },
  ],
  normal: [],
  low: [
    { Name: "X-Priority", Value: "5" },
    { Name: "Importance", Value: "low" },
  ],
};

function unsupported(field: string, reason: string): RefusedEmail {
  return new RefusedEmail("UNSUPPORTED_OPTION", reason, { field });
}

function invalid(field: string, reason: string): RefusedEmail {
  return new RefusedEmail("INVALID_OPTION", reason, { field });
}

function isText(value: JsonValue): value is string {
  return typeof value === "string";
}

/** SES sends at once and has no per-message schedule. */
export function refuseSchedule(schedule: ScheduleOptions | undefined): void {
  if (Object.values(schedule ?? {}).some((value) => value !== undefined)) {
    throw unsupported("schedule", "Amazon SES cannot schedule an email");
  }
}

/** SES replaces a `Message-ID` header with its own value. */
export function refuseMessageId(messageId: string | undefined): void {
  if (messageId !== undefined) {
    throw unsupported("messageId", "Amazon SES sets the Message-ID itself");
  }
}

function toStatus(enabled: boolean | undefined) {
  if (enabled === undefined) {
    return undefined;
  }
  return enabled ? "ENABLED" : "DISABLED";
}

export function toOverrides(
  tracking: TrackingOptions | undefined,
): ConfigurationOverrides | undefined {
  if (tracking?.trackingDomain !== undefined) {
    throw unsupported(
      "tracking.trackingDomain",
      "Amazon SES sets the tracking domain on the configuration set, not on the email",
    );
  }
  const opens = tracking?.disabled ? false : tracking?.opens;
  const clicks = tracking?.disabled ? false : tracking?.clicks;
  if (opens === undefined && clicks === undefined) {
    return undefined;
  }
  return {
    Tracking: {
      OpenTrackingEnabled: toStatus(opens),
      ClickTrackingEnabled: toStatus(clicks),
    },
  };
}

function toTag(field: string, name: string, value: string): MessageTag {
  if (!TAG_TEXT.test(name) || !TAG_TEXT.test(value)) {
    throw invalid(
      field,
      `Amazon SES tags hold 1 to 256 ASCII letters, digits, underscores or dashes, got "${name}" with the value "${value}"`,
    );
  }
  return { Name: name, Value: value };
}

/** Both become SES message tags: a tag as its name with the value `true`, a metadata entry as its key and value. */
export function toMessageTags({
  tags = [],
  metadata = {},
}: Pick<EmailParams, "tags" | "metadata">): MessageTag[] {
  const names = new Set(tags);
  const clash = Object.keys(metadata).find((key) => names.has(key));
  if (clash !== undefined) {
    throw invalid(
      "metadata",
      `"${clash}" is both a tag and a metadata key, and Amazon SES holds one value per name`,
    );
  }
  return [
    ...[...names].map((tag) => toTag("tags", tag, "true")),
    ...Object.entries(metadata).map(([key, value]) =>
      toTag("metadata", key, value),
    ),
  ];
}

function toHeader(field: string, name: string, value: string): MessageHeader {
  if (
    !PRINTABLE_ASCII.test(value) ||
    name.length + value.length > MAX_HEADER_LENGTH
  ) {
    throw invalid(
      field,
      `Amazon SES takes a ${name} header of printable ASCII, ${MAX_HEADER_LENGTH} characters with its name`,
    );
  }
  return { Name: name, Value: value };
}

export function toHeaders(
  params: Pick<EmailParams, "inReplyTo" | "references" | "priority">,
): MessageHeader[] {
  const { inReplyTo, references = [], priority = "normal" } = params;
  const headers = [...PRIORITY_HEADERS[priority]];
  const thread = Array.isArray(references) ? references.join(" ") : references;
  if (inReplyTo !== undefined) {
    headers.push(toHeader("inReplyTo", "In-Reply-To", inReplyTo));
  }
  if (thread !== "") {
    headers.push(toHeader("references", "References", thread));
  }
  return headers;
}

/** Reads `configurationSetName`, the one provider option this module knows, and refuses any other. */
export function readConfigurationSetName(
  options: JsonObject = {},
): string | undefined {
  const { configurationSetName, ...others } = options;
  const unread = Object.keys(others).find((key) => others[key] !== undefined);
  if (unread !== undefined) {
    throw unsupported(
      `providerOptions.${unread}`,
      "The only provider option of @antelopejs/ses is configurationSetName",
    );
  }
  if (configurationSetName !== undefined && !isText(configurationSetName)) {
    throw invalid(
      "providerOptions.configurationSetName",
      "configurationSetName must be a string",
    );
  }
  return configurationSetName;
}
