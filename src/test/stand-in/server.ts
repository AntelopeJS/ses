import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
} from "node:http";
import {
  type ServerOptions,
  createServer as createTlsServer,
} from "node:https";
import type { AddressInfo } from "node:net";
import { text as readText } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { ApiError, badRequest } from "./rules";
import { StandInAccount } from "./account";
import { isSendBulkEmail, isSendEmail } from "./wire";

/**
 * What the next request meets instead of the API's own answer. `error` answers that error, and the API
 * takes nothing. With every other kind the API takes the email, then: `drop` closes the connection
 * before the answer, `hang` never answers, `stall` sends only the start of the answer, and `garbage`
 * answers with something that is not its JSON.
 */
export type Fault =
  | { kind: "error"; status: number; type: string; message: string }
  | { kind: "drop" | "hang" | "stall" | "garbage" };

export interface LoggedRequest {
  operation: string;
  at: number;
  bytes: number;
  recipients: number;
}

export interface StandInOptions {
  /** Milliseconds the API takes to answer. */
  latency?: number;
  tls?: ServerOptions;
}

const OPERATIONS = new Map([
  ["POST /v2/email/outbound-emails", "SendEmail"],
  ["POST /v2/email/outbound-bulk-emails", "SendBulkEmail"],
  ["GET /v2/email/account", "GetAccount"],
]);

/** `Credential=<access key>/<date>/<region>/ses/aws4_request` in the `Authorization` header. */
const CREDENTIAL = /Credential=([^/]+)\/\d+\/([^/]+)\/ses\//;

function answer(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

/** An HTTP server that answers the part of the SES API v2 this module uses. `SOURCES.md` lists what each answer rests on. */
export class StandIn {
  readonly account = new StandInAccount();
  readonly requests: LoggedRequest[] = [];
  readonly faults: Fault[] = [];
  /** The Regions the requests were signed for. */
  readonly regions: string[] = [];
  latency: number;
  connections = 0;
  inFlight = 0;
  peakInFlight = 0;
  private readonly server: Server;
  private readonly scheme: string;

  constructor({ latency = 0, tls }: StandInOptions = {}) {
    this.latency = latency;
    this.scheme = tls ? "https" : "http";
    const listener = (
      request: IncomingMessage,
      response: ServerResponse,
    ): void => {
      void this.handle(request, response);
    };
    this.server = tls ? createTlsServer(tls, listener) : createServer(listener);
    this.server.on(tls ? "secureConnection" : "connection", () => {
      this.connections += 1;
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", resolve);
    });
    return this.endpoint;
  }

  get endpoint(): string {
    return originOf(this.server, this.scheme);
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => {
      this.server.close(resolve);
    });
  }

  /** Forgets what earlier tests sent and set. */
  reset(): void {
    this.account.reset();
    this.requests.length = 0;
    this.faults.length = 0;
    this.regions.length = 0;
    this.latency = 0;
    this.connections = 0;
    this.peakInFlight = 0;
  }

  count(operation: string): number {
    return this.requests.filter((request) => request.operation === operation)
      .length;
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    response.once("close", () => {
      this.inFlight -= 1;
    });
    const at = performance.now();
    const text = await readText(request);
    const operation =
      OPERATIONS.get(`${request.method} ${request.url}`) ?? "UnknownOperation";
    const fault = operation === "GetAccount" ? undefined : this.faults.shift();
    const logged = { operation, at, bytes: Buffer.byteLength(text) };
    await sleep(this.latency);

    try {
      if (fault?.kind === "error") {
        this.requests.push({ ...logged, recipients: 0 });
        throw new ApiError(fault.status, fault.type, fault.message);
      }
      this.checkKey(request);
      const { body, recipients } = this.run(operation, text, at);
      this.requests.push({ ...logged, recipients });
      this.reply(response, JSON.stringify(body), fault);
    } catch (error) {
      if (!(error instanceof ApiError)) {
        throw error;
      }
      response.setHeader("x-amzn-ErrorType", error.type);
      answer(
        response,
        error.status,
        JSON.stringify({ message: error.message }),
      );
    }
  }

  private checkKey(request: IncomingMessage): void {
    const [, key, region = ""] =
      CREDENTIAL.exec(request.headers.authorization ?? "") ?? [];
    this.regions.push(region);
    if (key !== this.account.accessKeyId) {
      throw new ApiError(
        403,
        "UnrecognizedClientException",
        "The security token included in the request is invalid.",
      );
    }
  }

  private run(operation: string, text: string, at: number) {
    if (operation === "GetAccount") {
      return { body: this.account.describe(), recipients: 0 };
    }
    const input: unknown = JSON.parse(text || "{}");
    const bytes = Buffer.byteLength(text);
    if (operation === "SendEmail" && isSendEmail(input)) {
      return this.account.sendEmail(input, bytes, at);
    }
    if (operation === "SendBulkEmail" && isSendBulkEmail(input)) {
      return this.account.sendBulkEmail(input, bytes, at);
    }
    throw badRequest("The request does not match the operation");
  }

  private reply(
    response: ServerResponse,
    body: string,
    fault: Fault | undefined,
  ): void {
    if (fault?.kind === "hang") {
      return;
    }
    if (fault?.kind === "drop") {
      response.destroy();
      return;
    }
    if (fault?.kind === "stall") {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      });
      response.write(body.slice(0, 5));
      return;
    }
    answer(
      response,
      200,
      fault?.kind === "garbage" ? "<html>proxy</html>" : body,
    );
  }
}

/** The origin of a server that listens on the loopback address. */
export function originOf(server: Server, scheme = "http"): string {
  const address = server.address();
  if (!isAddressInfo(address)) {
    throw new Error("The server is not listening");
  }
  return `${scheme}://127.0.0.1:${address.port}`;
}

function isAddressInfo(
  address: AddressInfo | string | null,
): address is AddressInfo {
  return typeof address === "object" && address !== null;
}
