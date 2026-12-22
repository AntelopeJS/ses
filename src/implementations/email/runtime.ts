import { AccountRate } from "./account-rate";
import { SesClient } from "./client";
import { type ResolvedConfig, type SesConfig, resolveConfig } from "./config";
import { SendGate } from "./gate";

/** What the module holds between `construct` and `destroy`. */
export interface Runtime {
  config: ResolvedConfig;
  client: SesClient;
  gate: SendGate;
  rate: AccountRate;
}

let runtime: Runtime | undefined;

export function openRuntime(config?: SesConfig): void {
  const resolved = resolveConfig(config);
  const client = new SesClient(resolved);
  closeRuntime();
  runtime = {
    config: resolved,
    client,
    gate: new SendGate(),
    rate: new AccountRate(resolved.maxSendRate, client),
  };
}

export function closeRuntime(): void {
  runtime?.gate.close();
  runtime?.client.destroy();
  runtime = undefined;
}

export function getRuntime(): Runtime {
  if (!runtime) {
    throw new Error("The SES module is not constructed");
  }
  return runtime;
}
