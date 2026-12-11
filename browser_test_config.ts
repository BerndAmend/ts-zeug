/**
 * Shared context types for the browser test suite.
 *
 * The broker runs in Node (`browser_test_setup.ts`) on an OS-assigned
 * ephemeral port (`0`) and provides its WebSocket URL to browser tests via
 * Vitest's `provide`/`inject` mechanism.
 */
declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- declaration merging requires interface
  export interface ProvidedContext {
    browserBrokerUrl: string;
  }
}

export {};
