export type Guard<T> = (value: unknown) => value is T;

export type Guarded<G> = G extends Guard<infer T> ? T : never;

type Guards = Record<string, Guard<unknown>>;

type Members<Required extends Guards, Optional extends Guards> = {
  [Key in keyof Required]: Guarded<Required[Key]>;
} & { [Key in keyof Optional]?: Guarded<Optional[Key]> };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string";
}

export function listOf<T>(isItem: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(isItem);
}

/** Accepts an object that holds every required member, any of the optional ones, and no other. */
export function objectOf<Required extends Guards, Optional extends Guards>(
  required: Required,
  optional: Optional,
): Guard<Members<Required, Optional>> {
  const members = new Map(Object.entries({ ...required, ...optional }));
  return (value): value is Members<Required, Optional> =>
    isObject(value) &&
    Object.keys(required).every((key) => Object.hasOwn(value, key)) &&
    Object.entries(value).every(([key, member]) => members.get(key)?.(member));
}

export function isTextRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(isText);
}
