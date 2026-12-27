import {
  GetAccountCommand,
  type SendBulkEmailCommandInput,
  type SendBulkEmailCommandOutput,
  SendBulkEmailCommand,
  type SendEmailCommandInput,
  type SendEmailCommandOutput,
  SendEmailCommand,
  SESv2Client,
  SESv2ServiceException,
} from "@aws-sdk/client-sesv2";

import type { ResolvedConfig } from "./config";
import { MAX_CALLS_IN_FLIGHT } from "./gate";
import {
  type CallResult,
  type Failure,
  type Unknown,
  failure,
  unknownOutcome,
} from "./outcome";

interface Attempt {
  signal: AbortSignal;
  dispatched: boolean;
}

const CONNECTION_TIMEOUT_MS = 5000;

/** The part of a call's time its connection may take, so that a connection that never opens fails before the call does. */
const CONNECTION_SHARE = 0.9;

const ACCOUNT_LOOKUP_TIMEOUT_MS = 5000;

const IDLE_SOCKET_MS = 10_000;

const HTTP_CLIENT_ERROR = 400;

const HTTP_REQUEST_TIMEOUT = 408;

const HTTP_TOO_MANY_REQUESTS = 429;

const HTTP_SERVER_ERROR = 500;

const THROTTLING_ERRORS = new Set([
  "ThrottlingException",
  "TooManyRequestsException",
]);

const CONTENT_ERRORS = new Set(["BadRequestException", "MessageRejected"]);

const DAILY_QUOTA = /daily message quota exceeded/i;

/** Errors of the host name, the connection, or the check of the certificate, which all come before the request. */
const UNCONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

const UNCONNECTED_MESSAGE =
  /did not establish a connection|before secure TLS connection was established/;

/** Node's error for a host with several addresses, when the connection to each of them failed. */
function connectionErrors(error: Error): Error[] {
  return error instanceof AggregateError
    ? error.errors.filter((cause) => cause instanceof Error)
    : [];
}

function messageOf(error: Error): string {
  return (
    error.message ||
    connectionErrors(error)
      .map(({ message }) => message)
      .join(", ")
  );
}

function neverConnected(error: NodeJS.ErrnoException): boolean {
  const causes = connectionErrors(error);
  return (
    (causes.length > 0 && causes.every(neverConnected)) ||
    error.syscall === "connect" ||
    (error.code !== undefined && UNCONNECTED_CODES.has(error.code)) ||
    UNCONNECTED_MESSAGE.test(error.message)
  );
}

function classifyAnswer(
  error: SESv2ServiceException,
  status: number,
): Failure | Unknown {
  if (status < HTTP_CLIENT_ERROR || status >= HTTP_SERVER_ERROR) {
    return unknownOutcome(`it answered HTTP ${status} ${error.name}`);
  }
  if (THROTTLING_ERRORS.has(error.name) || status === HTTP_TOO_MANY_REQUESTS) {
    return failure(error.name, error.message, {
      reason: DAILY_QUOTA.test(error.message) ? "other" : "throttled",
      retryable: true,
    });
  }
  return failure(error.name, error.message, {
    reason: CONTENT_ERRORS.has(error.name) ? "content" : "other",
    retryable: status === HTTP_REQUEST_TIMEOUT,
  });
}

function classifyError(error: Error, attempt: Attempt): Failure | Unknown {
  const status =
    error instanceof SESv2ServiceException
      ? error.$metadata.httpStatusCode
      : undefined;
  if (error instanceof SESv2ServiceException && status !== undefined) {
    return classifyAnswer(error, status);
  }
  return attempt.dispatched && !neverConnected(error)
    ? unknownOutcome(messageOf(error))
    : failure("SEND_FAILED", messageOf(error), { retryable: true });
}

/** The last SDK step before the request goes to the HTTP client, once it is signed. */
const LAST_STEP = { step: "deserialize", priority: "low" } as const;

function markDispatched(attempt: Attempt) {
  return <Args, Result>(next: (args: Args) => Promise<Result>) =>
    (args: Args): Promise<Result> => {
      attempt.dispatched = true;
      return next(args);
    };
}

export class SesClient {
  private readonly ses: SESv2Client;
  private readonly timeout: number;

  constructor(config: ResolvedConfig) {
    const agent = {
      keepAlive: true,
      maxSockets: MAX_CALLS_IN_FLIGHT,
      timeout: IDLE_SOCKET_MS,
    };
    this.timeout = config.requestTimeout;
    this.ses = new SESv2Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: config.credentials,
      maxAttempts: 1,
      requestHandler: {
        connectionTimeout: Math.min(
          CONNECTION_TIMEOUT_MS,
          this.timeout * CONNECTION_SHARE,
        ),
        httpAgent: agent,
        httpsAgent: agent,
      },
    });
  }

  sendEmail(
    input: SendEmailCommandInput,
  ): Promise<CallResult<SendEmailCommandOutput>> {
    return this.attempt((attempt) => {
      const command = new SendEmailCommand(input);
      command.middlewareStack.add(markDispatched(attempt), LAST_STEP);
      return this.ses.send(command, { abortSignal: attempt.signal });
    }, this.timeout);
  }

  sendBulkEmail(
    input: SendBulkEmailCommandInput,
  ): Promise<CallResult<SendBulkEmailCommandOutput>> {
    return this.attempt((attempt) => {
      const command = new SendBulkEmailCommand(input);
      command.middlewareStack.add(markDispatched(attempt), LAST_STEP);
      return this.ses.send(command, { abortSignal: attempt.signal });
    }, this.timeout);
  }

  async getMaxSendRate(): Promise<CallResult<number>> {
    const result = await this.attempt(
      (attempt) =>
        this.ses.send(new GetAccountCommand({}), {
          abortSignal: attempt.signal,
        }),
      Math.min(ACCOUNT_LOOKUP_TIMEOUT_MS, this.timeout),
    );
    if (result.kind !== "accepted") {
      return result;
    }
    const rate = result.value.SendQuota?.MaxSendRate ?? 0;
    return rate > 0
      ? { kind: "accepted", value: rate }
      : failure("SEND_FAILED", "The SES account has no sending rate");
  }

  destroy(): void {
    this.ses.destroy();
  }

  private async attempt<T>(
    run: (attempt: Attempt) => Promise<T>,
    timeout: number,
  ): Promise<CallResult<T>> {
    const controller = new AbortController();
    const attempt = { signal: controller.signal, dispatched: false };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`no answer within ${timeout} ms`));
        controller.abort();
      }, timeout);
    });

    try {
      return {
        kind: "accepted",
        value: await Promise.race([run(attempt), deadline]),
      };
    } catch (error) {
      return classifyError(
        error instanceof Error ? error : new Error(String(error)),
        attempt,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
