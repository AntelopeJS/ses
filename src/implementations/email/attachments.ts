import { createReadStream } from "node:fs";
import type { Attachment as SesAttachment } from "@aws-sdk/client-sesv2";
import type {
  Attachment,
  Base64Attachment,
  PathAttachment,
  UrlAttachment,
} from "@antelopejs/interface-email";

import { RefusedEmail } from "./outcome";

/** The largest message SES takes, in bytes once its attachments are base64. */
export const MAX_EMAIL_BYTES = 40_000_000;

const MAX_ATTACHMENT_BYTES = (MAX_EMAIL_BYTES / 4) * 3;

const HTTP_REQUEST_TIMEOUT = 408;

const HTTP_TOO_MANY_REQUESTS = 429;

const HTTP_SERVER_ERROR = 500;

const WEB_PROTOCOLS = new Set(["http:", "https:"]);

const BASE64 = /^[\d+/A-Za-z]*={0,2}$/;

function refuse(
  { filename }: Attachment,
  problem: string,
  retryable = false,
): RefusedEmail {
  return new RefusedEmail(
    "ATTACHMENT_FAILED",
    `Attachment "${filename}" ${problem}`,
    { field: "attachments", retryable },
  );
}

async function readBounded(
  attachment: Attachment,
  source: AsyncIterable<Uint8Array>,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.byteLength;
    if (size > MAX_ATTACHMENT_BYTES) {
      throw refuse(attachment, `is over ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readFile(attachment: PathAttachment): Promise<Buffer> {
  return readBounded(attachment, createReadStream(attachment.path));
}

async function download(
  attachment: UrlAttachment,
  timeout: number,
): Promise<Buffer> {
  const response = await fetch(attachment.url, {
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    const { status } = response;
    await response.body?.cancel();
    throw refuse(
      attachment,
      `could not be downloaded: HTTP ${status}`,
      status >= HTTP_SERVER_ERROR ||
        status === HTTP_REQUEST_TIMEOUT ||
        status === HTTP_TOO_MANY_REQUESTS,
    );
  }
  return response.body
    ? readBounded(attachment, response.body)
    : Buffer.alloc(0);
}

function decodeBase64(attachment: Attachment, content: string): Buffer {
  const compact = content.replace(/\s/g, "");
  if (!BASE64.test(compact) || compact.length % 4 === 1) {
    throw refuse(attachment, "is not valid base64");
  }
  return Buffer.from(compact, "base64");
}

function hasPath(attachment: Attachment): attachment is PathAttachment {
  return "path" in attachment && attachment.path !== undefined;
}

function hasUrl(attachment: Attachment): attachment is UrlAttachment {
  return "url" in attachment && attachment.url !== undefined;
}

function isBase64(attachment: Attachment): attachment is Base64Attachment {
  return "encoding" in attachment && attachment.encoding !== undefined;
}

/** Whether a download that got no answer may get one later. Any other URL fails the same way each time. */
function isWebUrl(url: string): boolean {
  return URL.canParse(url) && WEB_PROTOCOLS.has(new URL(url).protocol);
}

async function readContent(
  attachment: Attachment,
  timeout: number,
): Promise<Uint8Array> {
  if (hasPath(attachment)) {
    return readFile(attachment);
  }
  if (hasUrl(attachment)) {
    return download(attachment, timeout);
  }
  return isBase64(attachment)
    ? decodeBase64(attachment, attachment.content)
    : attachment.content;
}

function isInline({ cid, inline }: Attachment): boolean {
  return inline ?? cid !== undefined;
}

async function resolveAttachment(
  attachment: Attachment,
  timeout: number,
): Promise<SesAttachment> {
  let content: Uint8Array;
  try {
    content = await readContent(attachment, timeout);
  } catch (error) {
    if (error instanceof RefusedEmail) {
      throw error;
    }
    const cause = error instanceof Error ? error.message : String(error);
    throw refuse(
      attachment,
      `could not be read: ${cause}`,
      hasUrl(attachment) && isWebUrl(attachment.url),
    );
  }
  return {
    FileName: attachment.filename,
    ContentType: attachment.contentType,
    ContentId: attachment.cid,
    ContentDisposition: isInline(attachment) ? "INLINE" : "ATTACHMENT",
    ContentTransferEncoding: "BASE64",
    RawContent: content,
  };
}

export function encodedSize(attachments: SesAttachment[]): number {
  return attachments.reduce(
    (size, { RawContent }) =>
      size + Math.ceil((RawContent?.byteLength ?? 0) / 3) * 4,
    0,
  );
}

export async function resolveAttachments(
  attachments: Attachment[],
  timeout: number,
): Promise<SesAttachment[]> {
  const resolved = await Promise.all(
    attachments.map((attachment) => resolveAttachment(attachment, timeout)),
  );
  if (encodedSize(resolved) > MAX_EMAIL_BYTES) {
    throw new RefusedEmail(
      "EMAIL_TOO_LARGE",
      `The attachments are over the ${MAX_EMAIL_BYTES} bytes SES takes per email`,
      { field: "attachments" },
    );
  }
  return resolved;
}
