import { type ChildProcess, execFileSync, fork } from "node:child_process";
import path from "node:path";
import {
  type SendBulkEmailCommandInput,
  type SendEmailCommandInput,
  SendBulkEmailCommand,
  SendEmailCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2";

import { ACCESS_KEY_ID } from "../stand-in/account";
import { sendWithFetch } from "./signed-fetch";

const ROUNDS = 5;

/** Milliseconds the stand-in takes to answer where a row measures waiting. An assumption, not a measure of SES. */
const LATENCY_MS = 50;

const BULK_SIZE = 50;

const EMAIL: SendEmailCommandInput = {
  FromEmailAddress: "sender@example.com",
  Destination: { ToAddresses: ["success@simulator.amazonses.com"] },
  Content: {
    Simple: {
      Subject: { Data: "Benchmark" },
      Body: { Html: { Data: "<p>Hello</p>".repeat(400) } },
    },
  },
};

const BULK: SendBulkEmailCommandInput = {
  FromEmailAddress: "sender@example.com",
  DefaultContent: {
    Template: {
      TemplateContent: { Subject: "{{subject}}", Html: "<p>Hello</p>" },
      TemplateData: "{}",
    },
  },
  BulkEmailEntries: Array.from({ length: BULK_SIZE }, () => ({
    Destination: { ToAddresses: ["success@simulator.amazonses.com"] },
    ReplacementEmailContent: {
      ReplacementTemplate: { ReplacementTemplateData: '{"subject":"Hi"}' },
    },
  })),
};

interface ServerState {
  endpoint: string;
  connections: number;
  accepted: number;
}

interface Load {
  name: string;
  calls: number;
  concurrency: number;
  call: () => Promise<void>;
}

/** What one round of a load took. */
interface Round {
  callsPerSecond: number;
  cpuMsPerCall: number;
  connections: number;
}

interface Row {
  name: string;
  rounds: Round[];
}

function isServerState(value: unknown): value is ServerState {
  return (
    typeof value === "object" &&
    value !== null &&
    "endpoint" in value &&
    typeof value.endpoint === "string" &&
    "connections" in value &&
    typeof value.connections === "number" &&
    "accepted" in value &&
    typeof value.accepted === "number"
  );
}

function readState(server: ChildProcess): Promise<ServerState> {
  return new Promise((resolve, reject) => {
    server.once("message", (state) => {
      if (isServerState(state)) {
        resolve(state);
      } else {
        reject(new Error("The stand-in sent no state"));
      }
    });
  });
}

function askState(server: ChildProcess): Promise<ServerState> {
  const state = readState(server);
  server.send("state");
  return state;
}

async function runCalls({ calls, concurrency, call }: Load): Promise<void> {
  let left = calls;
  const work = async (): Promise<void> => {
    while (left > 0) {
      left -= 1;
      await call();
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
}

async function runRound(server: ChildProcess, load: Load): Promise<Round> {
  const before = await askState(server);
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  await runCalls(load);
  const seconds = (performance.now() - start) / 1000;
  const cpu = process.cpuUsage(cpuStart);
  const after = await askState(server);
  if (after.accepted - before.accepted !== load.calls) {
    throw new Error(`${load.name}: the stand-in did not take every call`);
  }
  return {
    callsPerSecond: load.calls / seconds,
    cpuMsPerCall: (cpu.user + cpu.system) / 1000 / load.calls,
    connections: after.connections - before.connections,
  };
}

/** Runs the loads in turn, round after round, so that drift favours none. The first round only warms them up. */
async function compare(server: ChildProcess, loads: Load[]): Promise<Row[]> {
  const rows = loads.map((load): Row => ({ name: load.name, rounds: [] }));
  for (let round = 0; round <= ROUNDS; round += 1) {
    for (const [index, load] of loads.entries()) {
      const result = await runRound(server, load);
      if (round > 0) {
        rows[index]?.rounds.push(result);
      }
    }
  }
  return rows;
}

function openClient(endpoint: string, keepAlive = true): SESv2Client {
  const agent = { keepAlive, maxSockets: 50 };
  return new SESv2Client({
    region: "eu-west-1",
    endpoint,
    credentials: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: "secret" },
    maxAttempts: 1,
    requestHandler: { httpAgent: agent, httpsAgent: agent },
  });
}

async function withServer(
  args: string[],
  run: (server: ChildProcess, endpoint: string) => Promise<Row[]>,
): Promise<Row[]> {
  const server = fork(path.join(__dirname, "server.js"), args);
  try {
    const { endpoint } = await readState(server);
    return await run(server, endpoint);
  } finally {
    server.kill();
  }
}

function summarize(values: number[], digits: number): string {
  const sorted = values.sort((a, b) => a - b);
  const [low, middle, high] = [0, Math.floor(sorted.length / 2), -1].map(
    (index) => sorted.at(index)?.toFixed(digits),
  );
  return `${middle} (${low} to ${high})`;
}

function print(title: string, rows: Row[], emailsPerCall = 1): void {
  console.log(`\n${title}\n`);
  console.log("| Variant | Emails/s | Client CPU ms per call | Connections |");
  console.log("| --- | --- | --- | --- |");
  for (const { name, rounds } of rows) {
    const emails = rounds.map((round) => round.callsPerSecond * emailsPerCall);
    const cpu = rounds.map((round) => round.cpuMsPerCall);
    const opened = rounds.map((round) => round.connections);
    console.log(
      `| ${name} | ${summarize(emails, 0)} | ${summarize(cpu, 2)} | ${summarize(opened, 0)} |`,
    );
  }
}

async function sendEmail(client: SESv2Client): Promise<void> {
  await client.send(new SendEmailCommand(EMAIL));
}

async function sendBulk(client: SESv2Client): Promise<void> {
  await client.send(new SendBulkEmailCommand(BULK));
}

async function compareClients(): Promise<void> {
  const rows = await withServer(["0"], (server, endpoint) => {
    const client = openClient(endpoint);
    const load = { calls: 2000, concurrency: 8 };
    return compare(server, [
      { ...load, name: "AWS SDK", call: () => sendEmail(client) },
      {
        ...load,
        name: "fetch, signed by hand",
        call: () => sendWithFetch(endpoint, EMAIL),
      },
    ]);
  });
  print("Client: SendEmail, 8 at once, no latency", rows);
}

/** Creates a throwaway certificate with the `openssl` command, and hands it to the stand-in's process. */
function createCertificate(): void {
  const pem = execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey rsa:2048 -nodes -days 1".split(" "),
      ..."-subj /CN=localhost -keyout - -out -".split(" "),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  process.env.BENCHMARK_KEY = pem;
  process.env.BENCHMARK_CERT = pem;
}

async function compareConnections(): Promise<void> {
  createCertificate();
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  const rows = await withServer(["0", "tls"], (server, endpoint) => {
    const reused = openClient(endpoint);
    const single = openClient(endpoint, false);
    const load = { calls: 300, concurrency: 1 };
    return compare(server, [
      { ...load, name: "Reused", call: () => sendEmail(reused) },
      { ...load, name: "One per call", call: () => sendEmail(single) },
    ]);
  });
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  print("Connections: SendEmail over TLS, one at a time, no latency", rows);
}

async function compareConcurrency(
  title: string,
  emailsPerCall: number,
  send: (client: SESv2Client) => Promise<void>,
): Promise<void> {
  const rows = await withServer([String(LATENCY_MS)], (server, endpoint) => {
    const client = openClient(endpoint);
    return compare(
      server,
      [1, 4, 8, 16, 25, 50].map((concurrency) => ({
        name: `${concurrency} at once`,
        calls: concurrency * 10,
        concurrency,
        call: () => send(client),
      })),
    );
  });
  print(title, rows, emailsPerCall);
}

async function main(): Promise<void> {
  await compareClients();
  await compareConnections();
  await compareConcurrency(
    `Concurrency: SendEmail, ${LATENCY_MS} ms per answer`,
    1,
    sendEmail,
  );
  await compareConcurrency(
    `Concurrency: SendBulkEmail of ${BULK_SIZE} emails, ${LATENCY_MS} ms per answer`,
    BULK_SIZE,
    sendBulk,
  );
}

void main();
