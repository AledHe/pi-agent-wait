declare module "@earendil-works/pi-ai" {
  export function StringEnum<const T extends readonly string[]>(values: T, options?: Record<string, unknown>): unknown;
}
