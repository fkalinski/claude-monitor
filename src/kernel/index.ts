/**
 * Zero-React / Zero-Ink Ring-0 Telemetry Kernel for `claude-monitor` (`./kernel`, `FB-CMON-001`).
 */

export * from "../types.js";
export * from "../pricing.js";
export * from "../parser.js";
export * from "../scanner.js";
export * from "../history.js";
export * from "../team-reader.js";
export * from "./antigravity.js";
export * from "./otel.js";
export * from "./quota-pool.js";
export * from "./pricing-policy.js";

/**
 * Provider-neutral session/token discovery adapter contract.
 */
export interface ProviderDiscoverySpi {
  readonly id: string;
  discoverSessionFiles(): Promise<string[]>;
  parseTokenEvents?(filePath: string): Promise<unknown[]>;
}
