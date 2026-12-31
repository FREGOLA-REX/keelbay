// Local ephemeral MCP transport for a single isolated experiment. Each
// request still passes through the real MCP server and daemon schema,
// turn/attempt fences, Work readers, provenance and submission transaction.
import { createKeelbayServer, withScopedServer } from "@keelbay/mcp";
import { isolatedCli, runIsolated } from "@keelbay/adapters";

export const routes = {
  terra: { provider: "codex", model: "gpt-5.4-mini", effort: "medium" },
  helium: { provider: "antigravity", model: "gemini-2.5-flash", effort: "high" },
  hydrogen: { provider: "antigravity", model: "gemini-2.5-flash", effort: "medium" },
  luna: { provider: "codex", model: "gpt-5.3-codex", effort: "high" },
  sol: { provider: "codex", model: "gpt-5.4", effort: "high" },
  neon: { provider: "antigravity", model: "gemini-2.5-pro", effort: "high" },
};

export async function assignedSession(rt, actor, assignment, route, prompt, observe, seconds = 180, options = {}) {
  const host = rt.modules;
  const work = host.service("work");
  const binding = work.history.assignment(actor, assignment);
  const delivery = rt.bus.deliveries.find(d => d.recipientSessionId === actor &&
    host.sourceMessage(d.messageId)?.dispatch?.ref === assignment && d.state === "submitted");
  if (!binding || !delivery?.submissionId) throw Error("trial_assignment_required");
  const permitted = ["keelbay_work_get", "keelbay_work_open", "keelbay_work_submit", "keelbay_read",
    "keelbay_search", "keelbay_individual_assets", "keelbay_individual_review", "keelbay_memory_search"];
  const available = options.tools ?? permitted;
  if (!available.every(t=>permitted.includes(t))) throw Error("trial_tool_denied");
  const project=options.project;
  if(project && project.tool.name!=="keelbay_check_project")throw Error("trial_tool_denied");
  const origin = { id: delivery.submissionId, assignment, agentPin: binding.attempt.agentPin ?? null,
    messageId: delivery.messageId, allowed: available };
  const signal = AbortSignal.timeout(seconds * 1000);
  const maxTools = Number.isInteger(options.maxTools) && options.maxTools > 0 ? options.maxTools : 30;
  let started = false, ended = false, count = 0;
  const check = () => {
    signal.throwIfAborted();
    if (ended) throw Error("trial_ended");
    host.turnSource(actor, origin);
    options.guard?.();
  };
  const catalog = () => {
    check();
    const view = host.catalog(actor, available, "agent", work.assignmentOmissions(actor, assignment), "work");
    const tools=view.tools.filter(t=>available.includes(t.name));
    if(project)tools.push(project.tool);
    return { ...view, revision: undefined, assignment, tools };
  };
  const names = catalog().tools.map(t => t.name);
  const client = {
    needsPairing: false, catalog,
    async invoke(name, args) {
      check();
      if (!started || ++count > maxTools || !names.includes(name)) throw Error("trial_tool_denied");
      if (args.attemptId && args.attemptId !== assignment || args.workId && args.workId !== binding.workId)
        throw Error("wrong_assignment");
      const at = Date.now();
      try {
        if(project && name===project.tool.name){
          // Reauthorize against the current assignment. The checker has
          // no access to any file outside its pre-bound public examples.
          const active=work.history.assignment(actor,assignment);
          if (!active||active.workId!==binding.workId) throw Error("trial_ended");
          work.resourceScope(actor,binding.workId,assignment);
          const ledger=await host.call("user","keelbay_work_evidence",{workId:binding.workId});
          const attempt=ledger.attempts.find(a=>a.id===assignment);
          check();
          if(!attempt||attempt.inputCoverage.some(v=>v.coverage!=="complete"))throw Error("originals_required");
          const result=project.run(args);
          check();
          observe({at,name,args,result});
          return result;
        }
        const result = await host.call(actor, name, args, check, origin);
        observe({ at, name, args, result });
        return result;
      } catch (error) { observe({ at, name, args, error: error.message }); throw error; }
    },
  };
  const mcp = createKeelbayServer(client, catalog(), {
    textEntries: isolatedCli(route).textEntries,
    onInvalidArguments: options.onInvalidArguments,
  });
  let outcome = "failed";
  try {
    const receipt = await withScopedServer(mcp, signal, async url => {
      const tools = { url, names };
      prompt = [
        "This is an isolated assignment. The complete list of authorized tools is on the Keelbay MCP server:",
        names.join(", "),
        "Begin with keelbay_work_get({}). Call these MCP tools directly. Do not inspect local paths, instructions or files, even for tool discovery. Read long evidence via nextOffset on the same keelbay_read ref.",
        prompt,
      ].join("\n");
      observe({ route, actor, assignment, names, prompt });
      return await runIsolated({ route, prompt, signal, tools, onUsage: options.onUsage, observe(method, type) {
        if (!method.includes("delta") && !type?.includes("chunk")) observe({ method, type });
      }, authorize() { check(); started = true; observe({sent:true}); } });
    }, request => observe({ request }));
    outcome = "no_result";
    return receipt;
  } finally {
    ended = true;
    // Mirror the native host. Work checks the submission identity and retains
    // any committed or pending result, including one preceding transport loss.
    if (started) work.turnEnded(assignment, origin.id, outcome);
  }
}
