/**
 * Compile-time exhaustiveness guard for discriminated unions.
 */
export function assertNever(value: never, context = 'Unexpected variant'): never {
  throw new Error(`${context}: ${String(value)}`);
}

/**
 * Standard discriminated union for async data slices (prevents illegal state combinations).
 */
export type AsyncState<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: T }
  | { readonly status: 'error'; readonly message: string };
