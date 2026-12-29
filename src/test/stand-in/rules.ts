import type { WireDestination } from "./wire";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const NAMED_ADDRESS = /<([^<>]*)>$/;
const PRINTABLE_ASCII = /^[ -~]*$/;
const TEMPLATE_TAG = /\{\{\s*(\w+)\s*\}\}/g;

export function badRequest(message: string): ApiError {
  return new ApiError(400, "BadRequestException", message);
}

export function recipientsOf(destination: WireDestination = {}): string[] {
  const { ToAddresses, CcAddresses, BccAddresses } = destination;
  return [ToAddresses, CcAddresses, BccAddresses].flatMap((list) => list ?? []);
}

export function checkAddress(address: string): void {
  const email = NAMED_ADDRESS.exec(address)?.[1] ?? address;
  if (!PRINTABLE_ASCII.test(address) || !ADDRESS.test(email)) {
    throw badRequest(`Illegal address: ${address}`);
  }
}

export function render(
  template: string | undefined,
  data: Map<string, string>,
): string | undefined {
  return template?.replace(
    TEMPLATE_TAG,
    (tag, name: string) => data.get(name) ?? tag,
  );
}
