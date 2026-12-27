import type { EmailAddressObject } from "@antelopejs/interface-email";

interface SesCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Session token of temporary credentials. */
  sessionToken?: string;
}

export interface SesConfig {
  /** AWS Region of the SES account. Defaults to the Region the AWS SDK finds, such as `AWS_REGION`. */
  region?: string;
  /** Explicit keys. Without them, the AWS SDK's default credential chain supplies the credentials. */
  credentials?: SesCredentials;
  /** Replaces the SES endpoint of the Region, for example with a VPC endpoint. */
  endpoint?: string;
  /** Configuration set of every email that names none in `providerOptions.configurationSetName`. */
  configurationSetName?: string;
  /** Sender of an email without `from`. */
  defaultSender?: EmailAddressObject;
  /** Regular expressions a recipient must match one of. Empty or omitted allows every recipient. */
  emailWhitelist?: string[];
  /** Recipients per second this process may send to. Defaults to the account's own rate, read with `GetAccount`. */
  maxSendRate?: number;
  /** Milliseconds one SES API call or attachment download may take. Defaults to 30000. */
  requestTimeout?: number;
}

export interface ResolvedConfig extends Omit<SesConfig, "emailWhitelist"> {
  recipientPatterns: RegExp[];
  requestTimeout: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The longest delay of a Node.js timer. A longer one fires after 1 ms. */
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function configError(key: string, problem: string): Error {
  return new Error(`[ses/email] Invalid config: ${key} ${problem}`);
}

function checkCredentials(credentials: SesCredentials): void {
  for (const key of ["accessKeyId", "secretAccessKey"] as const) {
    if (!isFilled(credentials[key])) {
      throw configError(
        `credentials.${key}`,
        "is missing. Set both keys, or remove `credentials` to use the AWS credential chain",
      );
    }
  }
}

export function resolveConfig(config: SesConfig = {}): ResolvedConfig {
  const { emailWhitelist = [], ...rest } = config;

  if (config.credentials) {
    checkCredentials(config.credentials);
  }
  for (const key of ["maxSendRate", "requestTimeout"] as const) {
    if (config[key] !== undefined && !isPositive(config[key])) {
      throw configError(key, "must be a positive number");
    }
  }
  const { requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS } = config;
  if (requestTimeout > MAX_REQUEST_TIMEOUT_MS) {
    throw configError(
      "requestTimeout",
      `must be at most ${MAX_REQUEST_TIMEOUT_MS}`,
    );
  }

  return {
    ...rest,
    recipientPatterns: emailWhitelist.map((pattern) => new RegExp(pattern)),
    requestTimeout: Math.ceil(requestTimeout),
  };
}
