import { Logging } from "@antelopejs/interface-core/logging";
import type {
  EmailAddress,
  EmailAddressObject,
  EmailParams,
} from "@antelopejs/interface-email";

import { RefusedEmail } from "./outcome";
import { getRuntime } from "./runtime";

export const MAX_RECIPIENTS = 50;

const PRINTABLE_ASCII = /^[ -~]*$/;

/** UTF-8 bytes that fit, as base64, in the 75 characters RFC 2047 allows an encoded word. */
const ENCODED_WORD_BYTES = 45;

/** Characters no single address holds, which would let one string carry several. */
const ADDRESS_BREAKERS = /[\s,;<>"]/;

/** The `Name <address>` form of an address. A name with a separator in it must be quoted, or it reads as another address. */
const NAMED_ADDRESS =
  /^(?:"((?:[^"\\\r\n]|\\.)*)" *|([^"<>,;\r\n]*))<([^<>]*)>$/;

export interface Recipients {
  to: string[];
  cc: string[];
  bcc: string[];
}

function isAddressString(address: EmailAddress): address is string {
  return typeof address === "string";
}

function toList(
  addresses: EmailAddress | EmailAddress[] | undefined,
): EmailAddress[] {
  if (!addresses) {
    return [];
  }
  return Array.isArray(addresses) ? addresses : [addresses];
}

function extractEmail(address: EmailAddress): string {
  return isAddressString(address) ? address : address.email;
}

/** Splits the `Name <address>` form. The name is empty when the text is an address alone. */
function parseAddress(text: string): Required<EmailAddressObject> {
  const [, quoted, plain = "", email = text] = NAMED_ADDRESS.exec(text) ?? [];
  return { email, name: quoted?.replace(/\\(.)/g, "$1") ?? plain.trim() };
}

/** The address alone, without the name a string can carry. */
function addressOf(address: EmailAddress): string {
  const email = extractEmail(address);
  return !isAddressString(address) && address.name
    ? email
    : parseAddress(email).email;
}

function encodeWords(text: string): string {
  const words: string[] = [];
  let word = "";
  for (const character of text) {
    if (Buffer.byteLength(word + character) > ENCODED_WORD_BYTES) {
      words.push(word);
      word = "";
    }
    word += character;
  }
  words.push(word);
  return words
    .map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`)
    .join(" ");
}

function quote(text: string): string {
  return `"${text.replace(/["\\]/g, String.raw`\$&`)}"`;
}

function formatAddress(address: EmailAddress, field: string): string {
  if (ADDRESS_BREAKERS.test(addressOf(address))) {
    throw new RefusedEmail(
      "INVALID_ADDRESS",
      `${JSON.stringify(extractEmail(address))} is not a single email address. Pass a display name as { email, name } and several addresses as an array`,
      { field },
    );
  }
  const text = extractEmail(address);
  if (!isAddressString(address) && address.name) {
    const { name } = address;
    return `${PRINTABLE_ASCII.test(name) ? quote(name) : encodeWords(name)} <${text}>`;
  }
  const { email, name } = parseAddress(text);
  return PRINTABLE_ASCII.test(name) ? text : `${encodeWords(name)} <${email}>`;
}

export function formatAddresses(
  addresses: EmailAddress | EmailAddress[] | undefined,
  field: string,
): string[] {
  return toList(addresses).map((address) => formatAddress(address, field));
}

export function getFirstRecipient(to: EmailAddress | EmailAddress[]): string {
  const first = toList(to)[0];
  return first ? extractEmail(first) : "";
}

function filterAllowed(
  addresses: EmailAddress | EmailAddress[] | undefined,
  field: string,
): string[] {
  const patterns = getRuntime().config.recipientPatterns;
  const allowed = toList(addresses).filter((address) => {
    const email = addressOf(address);
    const isAllowed =
      patterns.length === 0 || patterns.some((pattern) => pattern.test(email));
    if (!isAllowed) {
      Logging.Warn(`[ses/email] Recipient "${email}" filtered by whitelist`);
    }
    return isAllowed;
  });
  return formatAddresses(allowed, field);
}

/** The recipients the whitelist lets through, or `null` when it leaves no `to` recipient and the email is skipped. */
export function resolveRecipients(
  params: Pick<EmailParams, "to" | "cc" | "bcc">,
): Recipients | null {
  if (toList(params.to).length === 0) {
    throw new RefusedEmail("MISSING_RECIPIENT", "The email has no recipient", {
      field: "to",
    });
  }

  const recipients = {
    to: filterAllowed(params.to, "to"),
    cc: filterAllowed(params.cc, "cc"),
    bcc: filterAllowed(params.bcc, "bcc"),
  };
  if (recipients.to.length === 0) {
    Logging.Warn(
      "[ses/email] All recipients filtered by whitelist, skipping send",
    );
    return null;
  }

  const count = countRecipients(recipients);
  if (count > MAX_RECIPIENTS) {
    throw new RefusedEmail(
      "TOO_MANY_RECIPIENTS",
      `SES takes at most ${MAX_RECIPIENTS} recipients per email, got ${count}`,
      { field: "to" },
    );
  }
  return recipients;
}

export function countRecipients({ to, cc, bcc }: Recipients): number {
  return to.length + cc.length + bcc.length;
}

export function resolveSender(from: EmailAddress | undefined): string {
  const sender = from ?? getRuntime().config.defaultSender;
  if (!sender) {
    throw new RefusedEmail(
      "MISSING_SENDER",
      "No sender address provided and no default sender configured",
      { field: "from" },
    );
  }
  return formatAddress(sender, "from");
}
