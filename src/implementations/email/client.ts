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

/** One attempt of an API call, bounded in time. */
interface Attempt {
  signal: AbortSignal;
  /** Whether the request was handed to the network. Before that, SES cannot have taken the email. */
  dispatched: boolean;
}

const CONNECTION_TIMEOUT_MS = 5000;

const ACCOUNT_LOOKUP_TIMEOUT_MS = 5000;

/** Idle sockets close after this time, before the server drops one just as a request leaves on it. */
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

const UNCONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const UNCONNECTED_TIMEOUT = /did not establish a connection/;

/** Whether the error proves that no connection opened, so that no request left. */
function neverConnected(error: NodeJS.ErrnoException): boolean {
  return (
    error.syscall === "connect" ||
    (error.code !== undefined && UNCONNECTED_CODES.has(error.code)) ||
    UNCONNECTED_TIMEOUT.test(error.message)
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
    ? unknownOutcome(error.message)
    : failure("SEND_FAILED", error.message, { retryable: true });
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

/** The SES API v2 calls this module makes. Each makes one attempt and ends within its timeout. */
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
        connectionTimeout: Math.min(CONNECTION_TIMEOUT_MS, this.timeout),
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

  /** The account's maximum sending rate, in recipients per second. */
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

  /** Runs one attempt against a deadline that covers the credentials, the connection, and the whole answer. */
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
