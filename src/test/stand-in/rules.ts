import type {
  WireAttachment,
  WireDestination,
  WirePair,
  WireTemplate,
} from "./wire";

/** An error answer of the API: its HTTP status, its type and its message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

const MAX_RECIPIENTS = 50;
const MAX_INLINE_TEMPLATE_BYTES = 1_000_000;
const MAX_TEMPLATE_DATA_LENGTH = 262_144;
const MAX_HEADERS = 15;
const MAX_HEADER_LENGTH = 996;
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const NAMED_ADDRESS = /<([^<>]*)>$/;
const PRINTABLE_ASCII = /^[ -~]*$/;
const TAG_TEXT = /^[\w-]{1,256}$/;
const TEMPLATE_TAG = /\{\{\s*(\w+)\s*\}\}/g;
const RESERVED_HEADERS = new Set([
  "bcc",
  "cc",
  "content-disposition",
  "content-type",
  "date",
  "from",
  "message-id",
  "mime-version",
  "reply-to",
  "return-path",
  "subject",
  "to",
]);
const REFUSED_EXTENSIONS = [".bat", ".exe", ".js", ".vbs"];

export function badRequest(message: string): ApiError {
  return new ApiError(400, "BadRequestException", message);
}

export function recipientsOf(destination: WireDestination = {}): string[] {
  const { ToAddresses, CcAddresses, BccAddresses } = destination;
  return [ToAddresses, CcAddresses, BccAddresses].flatMap((list) => list ?? []);
}

export function checkAddress(address: string): void {
  const email = NAMED_ADDRESS.exec(address)?.[1] ?? address;
  if (!PRINTABLE_ASCII.test(address) || !ADDRESS.test(email)) {
    throw badRequest(`Illegal address: ${address}`);
  }
}

export function checkRecipientCount(count: number): void {
  if (count === 0) {
    throw badRequest("Must have at least one destination");
  }
  if (count > MAX_RECIPIENTS) {
    throw badRequest(`Recipient count exceeds ${MAX_RECIPIENTS}.`);
  }
}

export function checkTags(tags: WirePair[] = []): void {
  for (const { Name, Value } of tags) {
    if (!TAG_TEXT.test(Name) || !TAG_TEXT.test(Value)) {
      throw badRequest(`Invalid tag: ${Name}`);
    }
  }
}

export function checkHeaders(headers: WirePair[] = []): void {
  if (headers.length > MAX_HEADERS) {
    throw badRequest("Too many headers");
  }
  for (const { Name, Value } of headers) {
    if (
      RESERVED_HEADERS.has(Name.toLowerCase()) ||
      !PRINTABLE_ASCII.test(Value) ||
      Name.length + Value.length > MAX_HEADER_LENGTH
    ) {
      throw badRequest(`Invalid header: ${Name}`);
    }
  }
}

export function checkAttachments(attachments: WireAttachment[] = []): void {
  for (const { FileName } of attachments) {
    if (REFUSED_EXTENSIONS.some((extension) => FileName.endsWith(extension))) {
      throw badRequest(`Unsupported attachment type: ${FileName}`);
    }
  }
}

export function checkInlineTemplate(
  template: WireTemplate,
  requestBytes: number,
  data: string[],
): void {
  if (template.TemplateContent && requestBytes > MAX_INLINE_TEMPLATE_BYTES) {
    throw badRequest("The request is over 1 MB");
  }
  if (data.some(({ length }) => length > MAX_TEMPLATE_DATA_LENGTH)) {
    throw badRequest("TemplateData is over 262144 characters");
  }
}

/** Fills the tags of a template. Returns `null` when one has no value, which SES accepts and then fails to render. */
export function render(
  template: string | undefined,
  data: Map<string, string>,
): string | null | undefined {
  const names = [...(template ?? "").matchAll(TEMPLATE_TAG)].map(
    ([, name = ""]) => name,
  );
  if (names.some((name) => !data.has(name))) {
    return null;
  }
  return template?.replace(
    TEMPLATE_TAG,
    (_tag, name: string) => data.get(name) ?? "",
  );
}
