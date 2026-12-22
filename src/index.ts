import { ImplementInterface } from "@antelopejs/interface-core";

import type { SesConfig } from "./implementations/email/config";
import { closeRuntime, openRuntime } from "./implementations/email/runtime";

export async function construct(config?: SesConfig): Promise<void> {
  openRuntime(config);

  void ImplementInterface(
    await import("@antelopejs/interface-email"),
    await import("./implementations/email"),
  );
}

export function destroy(): void {
  closeRuntime();
}

export function start(): void {}

export function stop(): void {}
