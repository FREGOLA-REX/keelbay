import type { Host, Plugin } from "./host.js";
import type { Reranker } from "./retrieval.js";

// Trusted local plugins operate only on the current authorized projection.
// Do not persist text, corpus statistics, embeddings or query results.
export type SemanticChannels = {
  revision: string;
  /** Optional per-passage character cap (defaults to 480; 32K Jina MLX uses 2400). */
  maxChars?: number;
  /** Explicit unavailability marker so semantic=true falls back visibly instead of faking success. */
  unavailable?: string;
  vectors?: Reranker;
  rerank?: Reranker;
  /** Optional hook invoked on revocation/policy_epoch change to drop any transient adapter state. */
  clearCache?: () => void;
};

export class SemanticUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SemanticUnavailableError";
  }
}

export function semanticPlugin(channels: SemanticChannels): Plugin {
  if (!channels.revision || (!channels.vectors && !channels.rerank && !channels.unavailable))
    throw Error("invalid_semantic_plugin");
  return { name: "semantic", requires: ["learning"], install(host) { host.provide(Object.freeze({ ...channels })); } };
}

export function localChannels(host: Host): SemanticChannels | undefined {
  const control = host.service<{ runtime: { policy: { semantic?: boolean } } }>("learning");
  if (control?.runtime.policy.semantic !== true) return;
  return host.service<SemanticChannels>("semantic") ?? {
    revision: "unconfigured",
    unavailable: "semantic_adapter_not_configured",
  };
}
