import { createHash, createHmac } from "node:crypto";
import type { SendEmailCommandInput } from "@aws-sdk/client-sesv2";

import { ACCESS_KEY_ID } from "../stand-in/account";

const REGION = "eu-west-1";
const PATH = "/v2/email/outbound-emails";

function hmac(key: string | Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Signs one `SendEmail` request with Signature Version 4: what the module would hold without the SDK. */
function sign(host: string, body: string) {
  const time = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const scope = `${time.slice(0, 8)}/${REGION}/ses/aws4_request`;
  const canonical = [
    "POST",
    PATH,
    "",
    "content-type:application/json",
    `host:${host}`,
    `x-amz-date:${time}`,
    "",
    "content-type;host;x-amz-date",
    sha256(body),
  ].join("\n");
  const key = [REGION, "ses", "aws4_request"].reduce(
    hmac,
    hmac("AWS4secret", time.slice(0, 8)),
  );
  const signature = hmac(
    key,
    ["AWS4-HMAC-SHA256", time, scope, sha256(canonical)].join("\n"),
  ).toString("hex");
  return {
    "content-type": "application/json",
    "x-amz-date": time,
    authorization: `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/${scope}, SignedHeaders=content-type;host;x-amz-date, Signature=${signature}`,
  };
}

export async function sendWithFetch(
  endpoint: string,
  input: SendEmailCommandInput,
): Promise<void> {
  const body = JSON.stringify(input);
  const response = await fetch(`${endpoint}${PATH}`, {
    method: "POST",
    headers: sign(new URL(endpoint).host, body),
    body,
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  await response.json();
}
