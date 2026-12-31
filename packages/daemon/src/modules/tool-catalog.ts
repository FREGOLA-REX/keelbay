import type { OmittedInputs, ReaderConnection } from "../identity.js";
import { usesFileInbox } from "@keelbay/core";
import { createHash } from "node:crypto";
import type { MemoryBus } from "@keelbay/core/node";
import { z } from "zod";
import { requireThat, type TurnOrigin, permitsFileAccess, type Actor, type Plugin } from "./host-contract.js";
type Audience = "agent" | "reader" | "inline";
type Tool = {
  owner: string;
  description: string;
  schema: z.ZodObject;
  dispatched?: z.ZodObject;
  views?: Record<Audience, z.ZodObject>;
  readonly: boolean;
  visible: (actor: Actor) => boolean;
  execute: (actor: Actor, input: any, recheck?: () => void, origin?: TurnOrigin, reader?: ReaderConnection) => unknown;
};

// The projection changes only what a native turn can see. Invocation
// always passes through Host, with its actual caller and delivery.
export class ToolCatalog {
  private readonly tools = new Map<string, Tool>();
  private readonly schemaDigests = new WeakMap<z.ZodObject, string>();
  constructor(
    private readonly bus: MemoryBus,
    private readonly mounted: ReadonlyMap<string, { plugin: Plugin }>,
    private readonly installing: () => string,
  ) {}
  private schemaDigest(schema: z.ZodObject): string {
    const cached = this.schemaDigests.get(schema);
    if (cached) return cached;
    let jsonSchema: unknown;
    try {
      jsonSchema = z.toJSONSchema(schema, { io: "input" });
    } catch {
      jsonSchema = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    }
    const digest = createHash("sha256").update(JSON.stringify(jsonSchema)).digest("hex");
    this.schemaDigests.set(schema, digest);
    return digest;
  }
  get(name: string) {
    return this.tools.get(name);
  }
  remove(name: string) {
    for (const [k, t] of this.tools) if (t.owner === name) this.tools.delete(k);
  }
  tool<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    readonly: boolean,
    execute: (
      actor: Actor,
      input: z.output<S>,
      recheck?: () => void,
      origin?: TurnOrigin,
      reader?: ReaderConnection,
    ) => unknown,
    visible: (actor: Actor) => boolean = () => true,
    // Describe the agent-facing subset. Execution always validates the full
    // contract and checks current authority, even for older MCP clients.
    projection?: ((schema: S, audience: Audience) => z.ZodObject) | { outsideDispatch(schema: S): z.ZodObject },
  ) {
    requireThat(this.installing() && !this.tools.has(name), "duplicate_tool");
    // A module can derive an argument from its own authenticated dispatch.
    // Keep the original strict shape for all other turns and session clients.
    const agentView = typeof projection === "function" ? projection : undefined;
    const bound = typeof projection === "object" ? projection : undefined;
    this.tools.set(name, {
      owner: this.installing(),
      description,
      readonly,
      execute,
      visible,
      schema: bound ? bound.outsideDispatch(schema) : schema,
      dispatched: bound ? schema : undefined,
      views: agentView && {
        agent: agentView(schema, "agent"),
        reader: agentView(schema, "reader"),
        inline: agentView(schema, "inline"),
      },
    });
  }

  private visibleEntries(actor?: Actor, allowed?: readonly string[], readonly = false) {
    if (!actor) return [];
    return [...this.tools].filter(([name, tool]) =>
      (!readonly || tool.readonly) && (!allowed || allowed.includes(name)) && tool.visible(actor));
  }

  // A capability preflight needs current visibility, not a serialization
  // of every input schema. Never retain a visibility result across calls.
  toolNames(actor: Actor, allowed?: readonly string[]) {
    return this.visibleEntries(actor, allowed).map(([name]) => name);
  }

  /**
   * Lightweight, memoized contract digest strictly scoped to an explicit `allowed` tool list (`PG1-D`).
   * Captures `readonly`, full input schema, dispatched schema, and audience projections (`agent`/`reader`/`inline`)
   * without re-serializing all schemas on hot overview reads or reacting to unrelated tools.
   */
  toolContractDigest(actor: Actor, allowed: readonly string[]) {
    const uniqueAllowed = [...new Set(allowed)].sort();
    const rows: unknown[] = [];
    for (const name of uniqueAllowed) {
      const t = this.tools.get(name);
      if (!t || !t.visible(actor)) continue;
      if (actor === "user") {
        rows.push([
          name,
          t.readonly,
          this.schemaDigest(t.schema),
          ...(t.dispatched ? [this.schemaDigest(t.dispatched)] : []),
          ...(t.views
            ? [
                this.schemaDigest(t.views.agent),
                this.schemaDigest(t.views.reader),
                this.schemaDigest(t.views.inline),
              ]
            : []),
        ]);
      } else {
        rows.push([
          name,
          t.readonly,
          this.schemaDigest(t.views?.agent ?? t.schema),
          this.schemaDigest(t.views?.inline ?? t.schema),
          this.schemaDigest(t.views?.reader ?? t.schema),
          ...(t.dispatched ? [this.schemaDigest(t.dispatched)] : []),
        ]);
      }
    }
    return createHash("sha256")
      .update(JSON.stringify(["tool_contract/v1", actor === "user" ? "user" : "member", rows]))
      .digest("hex");
  }

  readTools(actor: Actor) {
    return this.visibleEntries(actor, undefined, true).map(([name]) => name);
  }

  // Only visible capabilities affect the change signal. The original
  // communication tools are rendered by MCP from the same projection.
  private catalogView(actor?: Actor, allowed?: readonly string[], omit?: OmittedInputs, dispatch?: string) {
    const modules = [...this.mounted.keys()];
    const entries = this.visibleEntries(actor, allowed);
    const session = actor && this.bus.sessions.get(actor);
    const reportsExecution = !!session && this.mounted.has("communication") && usesFileInbox(session);
    const revision = createHash("sha256")
      .update(
        JSON.stringify([
          modules,
          entries.map(([name]) => name),
          allowed,
          reportsExecution,
          ...(omit ? [omit] : []),
          ...(dispatch ? [dispatch] : []),
        ]),
      )
      .digest("hex");
    return { modules, entries, reportsExecution, revision };
  }

  onCatalogChange(actor: Actor, check: () => void) {
    return this.bus.onEvent(({ eventType, entityId, payload }) => {
      switch (eventType) {
        case "ModuleChanged": {
          const module = String(payload.module);
          if (module === "room_trust") {
            check();
          } else if (module === "reader_access") {
            if (entityId === actor) check();
          } else if (module === "grants" ? entityId === actor : this.mounted.get(module)?.plugin.affectsCatalog?.(entityId, actor)) {
            check();
          }
          break;
        }
        case "MembershipChanged":
          if (this.bus.participants.get(entityId)?.sessionId === actor) check();
          break;
        case "SessionBindingChanged":
        case "SessionCommunicationChanged":
        case "SessionUpdated":
          if (entityId === actor) check();
      }
    });
  }

  catalogRevision(actor: Actor, allowed?: readonly string[], omit?: OmittedInputs, dispatch?: string) {
    return this.catalogView(actor, allowed, omit, dispatch).revision;
  }

  catalog(
    actor?: Actor,
    allowed?: readonly string[],
    audience: "agent" | "reader" = "agent",
    omit?: OmittedInputs,
    dispatch?: string,
  ) {
    const { modules, entries, reportsExecution, revision } = this.catalogView(actor, allowed, omit, dispatch);
    const view =
      audience === "agent" && (!permitsFileAccess(allowed) || !this.mounted.has("communication")) ? "inline" : audience;
    const input = (name: string, t: Tool) => {
      const scoped = dispatch === t.owner && audience === "agent" ? t.dispatched : undefined;
      const schema = actor === "user" ? t.schema : (scoped ?? t.views?.[view] ?? t.schema);
      const input = z.toJSONSchema(schema, { io: "input" });
      // Only optional fields can be hidden. Never mutate the registered
      // contract, or let a projected view affect another worker.
      if (actor !== "user" && input.properties) {
        const omittedFields = omit?.[name] ?? [];
        for (const field of omittedFields) if (!input.required?.includes(field)) delete input.properties[field];
        // dag-ui: On plain scoped author steps (neither review nor team-selection), also prune review-only
        // nested `attestedRef` from `keelbay_work_submit.items[]` to keep scoped worker MCP schema <= 9 KiB.
        if (
          name === "keelbay_work_submit" &&
          omittedFields.includes("changeRequests") &&
          omittedFields.includes("reviewGap")
        ) {
          const itemsProp = input.properties.items as { items?: { properties?: Record<string, unknown> } } | undefined;
          if (itemsProp?.items?.properties && "attestedRef" in itemsProp.items.properties) {
            delete itemsProp.items.properties.attestedRef;
          }
        }
      }
      return input;
    };
    // The pairing endpoint always asks for the reader catalog, even if the
    // same session can independently operate as a room member.
    return {
      ...(allowed ? { allowed } : {}),
      ...(actor ? { reportsExecution } : {}),
      modules,
      revision,
      tools: entries.map(([name, t]) => ({
        name,
        description: t.description,
        readonly: t.readonly,
        inputSchema: input(name, t),
      })),
    };
  }
}
