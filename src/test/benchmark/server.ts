import type { ServerOptions } from "node:https";

import { StandIn } from "../stand-in/server";

async function main(): Promise<void> {
  const [, , latency, tls] = process.argv;
  const options: ServerOptions | undefined = tls
    ? { key: process.env.BENCHMARK_KEY, cert: process.env.BENCHMARK_CERT }
    : undefined;
  const standIn = new StandIn({ latency: Number(latency), tls: options });
  standIn.account.enforcesRate = false;
  const endpoint = await standIn.start();
  const report = (): void => {
    process.send?.({
      endpoint,
      connections: standIn.connections,
      accepted: standIn.requests.filter(({ recipients }) => recipients > 0)
        .length,
    });
  };
  process.on("message", report);
  report();
}

void main();
