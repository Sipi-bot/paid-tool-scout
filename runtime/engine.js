// engine.js - compact browser runtime for the Open Agentic Web MVP profile.
// Implements: network parse/validate, cycle detection, agent loop over an
// OpenAI-compatible router, agent-to-agent delegation, registered local site
// actions, MCP tools/list + tools/call with consent, peer-network loading
// (links.json -> agent-manifest.json -> network.json), execution budgets,
// deny-by-default private context (sly_data), and typed visible errors.
// No third-party code. The BYOK key lives in the caller's hands and is only
// ever attached to router requests - never to peer or action fetches.

export class AgentWebError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details || {};
  }
}

const ERR = {
  INVALID_NETWORK: "invalid_network",
  CYCLE: "composition_cycle",
  BUDGET: "over_budget",
  DENIED_ORIGIN: "denied_origin",
  CONSENT_DENIED: "consent_denied",
  KEY_MISSING: "key_missing",
  UPSTREAM: "upstream_failure",
};

// ---------- validation ----------

export function validateNetwork(net) {
  const errs = [];
  if (!net || typeof net !== "object") throw new AgentWebError(ERR.INVALID_NETWORK, "network is not an object");
  if (!net.metadata || typeof net.metadata.description !== "string" || !net.metadata.description.trim())
    errs.push("metadata.description must be a non-empty string");
  const agents = net.tools;
  if (!Array.isArray(agents) || agents.length === 0) errs.push("tools[] must list at least one agent");
  const names = new Set();
  for (const a of agents || []) {
    if (!a || typeof a.name !== "string" || !a.name.trim()) { errs.push("every agent needs a name"); continue; }
    if (names.has(a.name)) errs.push(`duplicate agent name: ${a.name}`);
    names.add(a.name);
    if (!a.function || typeof a.function.description !== "string" || !a.function.description.trim())
      errs.push(`agent ${a.name} needs function.description`);
    if (a.tools && !Array.isArray(a.tools)) errs.push(`agent ${a.name}: tools must be an array`);
    for (const ref of a.tools || []) {
      if (typeof ref === "string") continue; // internal agent name or external network URL
      if (ref && typeof ref === "object" && typeof ref.url === "string") continue; // MCP descriptor
      errs.push(`agent ${a.name}: unrecognised tool reference ${JSON.stringify(ref).slice(0, 60)}`);
    }
    if (a.instructions && typeof a.instructions !== "string") errs.push(`agent ${a.name}: instructions must be a string`);
    if (a.input_schema && typeof a.input_schema !== "object") errs.push(`agent ${a.name}: input_schema must be an object`);
    if (a.output_schema && typeof a.output_schema !== "object") errs.push(`agent ${a.name}: output_schema must be an object`);
  }
  const front = net.front_man || (agents && agents[0] && agents[0].name);
  if (!front || !names.has(front)) errs.push(`front_man "${front}" is not a listed agent`);
  if (errs.length) throw new AgentWebError(ERR.INVALID_NETWORK, `network failed validation: ${errs[0]}`, { errors: errs });
  return { front };
}

// Static delegation-graph cycle detection. Invoking the same agent twice in
// one run is NOT a cycle (spec 3.1); a cycle is an edge that returns to an
// agent already on the current delegation path of the static graph.
export function detectCycles(net) {
  const agents = new Map((net.tools || []).map((a) => [a.name, a]));
  const state = new Map(); // name -> 1 visiting | 2 done
  let cycle = null;
  const visit = (name, path) => {
    if (cycle) return;
    if (state.get(name) === 1) { cycle = path.slice(path.indexOf(name)).concat(name); return; }
    if (state.get(name) === 2) return;
    state.set(name, 1);
    const a = agents.get(name);
    for (const ref of (a && a.tools) || []) {
      if (typeof ref === "string" && agents.has(ref)) visit(ref, path.concat(name));
    }
    state.set(name, 2);
  };
  for (const name of agents.keys()) visit(name, []);
  if (cycle) throw new AgentWebError(ERR.CYCLE, `composition cycle: ${cycle.join(" -> ")}`, { cycle });
  return false;
}

// ---------- router (OpenAI-compatible, BYOK) ----------

// The credential is attached ONLY here. Nothing else in this file accepts it.
async function routerChat(R, router, signal, onDelta) {
  if (!router.baseUrl || !router.model) throw new AgentWebError(ERR.KEY_MISSING, "pick a router and model in the BYOK panel");
  if (router.requiresKey && !router.apiKey) throw new AgentWebError(ERR.KEY_MISSING, `no API key for ${router.baseUrl}`);
  const res = await R.fetchImpl(`${router.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(router.apiKey ? { Authorization: `Bearer ${router.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: router.model,
      messages: router.messages,
      tools: router.tools.length ? router.tools : undefined,
      stream: true,
      temperature: router.temperature ?? 0.2,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new AgentWebError(ERR.UPSTREAM, `router ${res.status}: ${body.slice(0, 180)}`, { status: res.status });
  }
  // SSE stream -> accumulate text + tool calls, surface deltas
  let text = "";
  const toolCalls = new Map();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      let j;
      try { j = JSON.parse(payload); } catch { continue; }
      const d = (j.choices && j.choices[0] && j.choices[0].delta) || {};
      if (d.content) { text += d.content; onDelta && onDelta(d.content); }
      for (const tc of d.tool_calls || []) {
        // OpenAI sends a numeric index per parallel call; Gemini sends unique ids
        // and no index, so keying on index alone concatenated every parallel call
        // into slot 0 (bug: "crypto_price_lookupgas_fees_snapshot"). Key by index
        // when present, else by id, else by insertion order.
        const key = tc.index !== undefined && tc.index !== null ? `i${tc.index}` : (tc.id || `n${toolCalls.size}`);
        if (!toolCalls.has(key)) {
          toolCalls.set(key, { id: tc.id || undefined, type: "function", function: { name: "", arguments: "" } });
        }
        const call = toolCalls.get(key);
        if (tc.id) call.id = tc.id;
        if (tc.function && tc.function.name) call.function.name += tc.function.name;
        if (tc.function && tc.function.arguments) call.function.arguments += tc.function.arguments;
        // Gemini 3 requires thought_signature (extra_content) echoed back with
        // assistant tool_calls on the next turn; keep it untouched.
        if (tc.extra_content) call.extra_content = { ...(call.extra_content || {}), ...tc.extra_content };
      }
    }
  }
  return { text, toolCalls: [...toolCalls.values()].map((c, i) => ({ ...c, id: c.id || `call_${i}` })) };
}

// ---------- runtime ----------

const DEFAULT_BUDGET = {
  max_agent_invocations: 24,
  max_action_calls: 12,
  max_peer_loads: 2,
  max_depth: 4,
  max_elapsed_ms: 120000,
};

export function createRuntime(opts = {}) {
  const R = {
    actions: opts.actions || new Map(), // name -> {name, purpose, input_schema, effect, handler(origin, args)}
    links: opts.links || { networks: {} },
    peerPolicy: opts.peerPolicy || { allowed_origins: [] },
    router: opts.router || null,
    budget: { ...DEFAULT_BUDGET, ...(opts.budget || {}) },
    consent: opts.consent || (async (req) => true), // interactive UI overrides; node tests auto-approve
    fetchImpl: opts.fetchImpl || ((url, init) => fetch(url, init)),
    slyData: opts.slyData || {}, // deny-by-default: never forwarded
    allowedSlyFields: opts.allowedSlyFields || [], // named allow rules only
    trace: [],
    consentMemory: new Set(), // session-scoped, per-origin
    now: () => Date.now(),
  };

  const trace = (ev) => { R.trace.push({ at: R.now(), ...ev }); opts.onTrace && opts.onTrace(R.trace[R.trace.length - 1]); };

  const originOf = (u) => { try { return new URL(u).origin; } catch { return u; } };

  function selfOrigin() {
    try { return typeof location !== "undefined" && location.href ? originOf(location.href) : null; } catch { return null; }
  }

  async function consentFor(origin, purpose) {
    const self = selfOrigin();
    if (!origin || self === origin) return true;
    if (R.consentMemory.has(origin)) { trace({ type: "consent", origin, purpose, remembered: true }); return true; }
    const ok = await R.consent({ origin, purpose });
    trace({ type: "consent", origin, purpose, approved: ok });
    if (ok) R.consentMemory.add(origin);
    return ok;
  }

  function originAllowed(origin) {
    return R.peerPolicy.allowed_origins.includes(origin);
  }

  function budgetCheck(kind) {
    const used = R.counters;
    const max = { agent: R.budget.max_agent_invocations, action: R.budget.max_action_calls, peer: R.budget.max_peer_loads }[kind];
    const key = { agent: "agents", action: "actions", peer: "peers" }[kind];
    if (used[key] >= max) throw new AgentWebError(ERR.BUDGET, `over budget: ${kind} calls used ${used[key]} of ${max}`, { kind, used: used[key], max });
    used[key] += 1;
    if (R.now() - used.startedAt > R.budget.max_elapsed_ms)
      throw new AgentWebError(ERR.BUDGET, `over budget: elapsed time exceeded ${R.budget.max_elapsed_ms}ms`, {});
  }

  // ----- site actions -----
  async function runAction(actionName, args, origin) {
    const a = R.actions.get(actionName);
    if (!a) throw new AgentWebError(ERR.INVALID_NETWORK, `unknown site action: ${actionName}`, { actionName });
    budgetCheck("action");
    // validate arguments against the declared JSON schema (lightweight)
    for (const req of (a.input_schema && a.input_schema.required) || []) {
      if (args[req] === undefined) throw new AgentWebError(ERR.INVALID_NETWORK, `action ${actionName}: missing argument ${req}`, { actionName });
    }
    trace({ type: "action", name: actionName, args, effect: a.effect, origin: origin || "self" });
    const out = await a.handler(origin, args, R);
    trace({ type: "action_result", name: actionName, ms: R.now() });
    return out;
  }

  // ----- MCP -----
  async function mcpToolList(descriptor, origin) {
    if (!(await consentFor(origin, "MCP tools/list discovery"))) throw new AgentWebError(ERR.CONSENT_DENIED, `consent denied for ${origin}`);
    const res = await R.fetchImpl(descriptor.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const ct = res.headers.get("content-type") || "";
    const raw = await res.text();
    const body = ct.includes("event-stream")
      ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).pop().slice(5).trim())
      : JSON.parse(raw);
    if (body.error) throw new AgentWebError(ERR.UPSTREAM, `MCP tools/list error: ${body.error.message}`);
    let tools = body.result.tools || [];
    if (descriptor.tools) tools = tools.filter((t) => descriptor.tools.includes(t.name));
    return tools;
  }

  async function mcpToolCall(descriptor, origin, name, args) {
    if (!(await consentFor(origin, `MCP tools/call ${name}`))) throw new AgentWebError(ERR.CONSENT_DENIED, `consent denied for ${origin}`);
    trace({ type: "mcp_call", url: descriptor.url, name, args });
    const res = await R.fetchImpl(descriptor.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
    });
    const ct = res.headers.get("content-type") || "";
    const raw = await res.text();
    const body = ct.includes("event-stream")
      ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).pop().slice(5).trim())
      : JSON.parse(raw);
    if (body.error) throw new AgentWebError(ERR.UPSTREAM, `MCP tools/call error: ${body.error.message}`);
    return body.result;
  }

  // ----- peer loading (spec 3.2) -----
  async function loadPeer(peerRef, depth, request) {
    const url = resolveLink(peerRef);
    const origin = originOf(url);
    if (!originAllowed(origin)) {
      throw new AgentWebError(ERR.DENIED_ORIGIN, `origin ${origin} is not in this site's peer policy`, { origin, peerRef });
    }
    if (!(await consentFor(origin, "load peer agent network"))) throw new AgentWebError(ERR.CONSENT_DENIED, `consent denied for ${origin}`);
    budgetCheck("peer");
    const base = url.slice(0, url.lastIndexOf("/") + 1);
    const wanted = url.slice(url.lastIndexOf("/") + 1);
    trace({ type: "peer_fetch", url: base + "agent-manifest.json" });
    const man = await (await R.fetchImpl(base + "agent-manifest.json")).json();
    const entry = (man.networks || []).find((n) => n.name === wanted);
    if (!entry) throw new AgentWebError(ERR.INVALID_NETWORK, `peer has no network named "${wanted}" (exact match required)`, { wanted });
    const netUrl = new URL(entry.hocon, base).toString();
    trace({ type: "peer_fetch", url: netUrl });
    const net = await (await R.fetchImpl(netUrl)).json();
    const v = validateNetwork(net); // throws invalid_network
    detectCycles(net);
    // Peer inherits OUR router; its manifest router metadata is ignored, and
    // no credential ever goes to the peer origin (fetches carry no auth header).
    // Private context: deny-by-default, only allow-listed fields pass.
    return runNetwork(net, request ?? "hello", { depth: depth + 1, label: `${origin}/${wanted}`, slyData: slyDataFor(`${origin}/${wanted}`, ctx.slyData || R.slyData) });
  }

  function resolveLink(ref) {
    if (/^https?:\/\//.test(ref)) return ref;
    for (const netMap of Object.values(R.links.networks || {})) {
      if (netMap[ref]) return netMap[ref];
    }
    throw new AgentWebError(ERR.INVALID_NETWORK, `unresolved peer link: ${ref} (no binding in links.json or user overrides)`, { ref });
  }

  // ----- sly_data (private context, deny-by-default) -----
  function slyDataFor(label, source) {
    const from = source || R.slyData;
    const out = {};
    for (const f of R.allowedSlyFields) if (f in from) out[f] = from[f];
    trace({ type: "sly_data", to: label || "local", forwarded: Object.keys(out) });
    return out;
  }

  // ----- agent loop -----
  async function runNetwork(net, userInput, ctx = {}) {
    const depth = ctx.depth || 0;
    if (depth > R.budget.max_depth) throw new AgentWebError(ERR.BUDGET, `over budget: delegation depth ${depth} > ${R.budget.max_depth}`, { depth });
    const { front } = validateNetwork(net);
    detectCycles(net);
    const agents = new Map(net.tools.map((a) => [a.name, a]));
    const history = [];
    budgetCheck("agent");

    const toolDefs = [];
    const peerNameMap = new Map(); // tool name -> original peer reference
    // The model sees only the FRONT agent's own capabilities; internal agents
    // are reachable through delegate_<name> tools built from that list.
    const frontAgent = agents.get(front);
    {
      const a = frontAgent;
      for (const ref of a.tools || []) {
        if (typeof ref === "string" && agents.has(ref)) {
          toolDefs.push({
            type: "function",
            function: {
              name: `delegate_${ref}`,
              description: `Delegate this sub-task to the internal agent "${ref}" (${agents.get(ref).function.description})`,
              parameters: agents.get(ref).input_schema || { type: "object", properties: { task: { type: "string" } } },
            },
          });
        } else if (typeof ref === "string" && R.actions.has(ref)) {
          const act = R.actions.get(ref);
          toolDefs.push({ type: "function", function: { name: ref, description: act.purpose, parameters: act.input_schema } });
        } else if (typeof ref === "string" && (/^https?:\/\//.test(ref) || R.links.networks && Object.values(R.links.networks).some((m) => m[ref]))) {
          const tName = `peer_${(ref.match(/[a-z0-9_]+/gi) || ["peer"]).join("_").slice(0, 40)}`;
          peerNameMap.set(tName, ref);
          toolDefs.push({
            type: "function",
            function: {
              name: tName,
              description: `Load and run the peer agent network "${ref}" in this browser (after consent)`,
              parameters: { type: "object", properties: { request: { type: "string", description: "what to ask the peer network" } }, required: ["request"] },
            },
          });
        } else if (ref && typeof ref === "object" && ref.url) {
          const origin = originOf(ref.url);
          let list = [];
          try { list = await mcpToolList(ref, origin); } catch (e) { trace({ type: "mcp_list_failed", url: ref.url, error: String(e.message) }); continue; }
          for (const t of list) {
            toolDefs.push({
              type: "function",
              function: {
                name: `mcp_${t.name}`.slice(0, 60),
                description: `[MCP ${origin}] ${t.description || t.name}`,
                parameters: t.inputSchema || { type: "object", properties: {} },
              },
              __mcp: { descriptor: ref, origin, tool: t.name },
            });
          }
        }
      }
    }
    // dedupe tool names, keep last
    const uniqueTools = new Map(toolDefs.map((t) => [t.function.name, t]));

    const sysInstr = (agents.get(front).instructions || "") +
      (net.metadata && net.metadata.system_suffix ? `\n${net.metadata.system_suffix}` : "");
    if (userInput !== null) history.push({ role: "user", content: String(userInput) });

    for (let hop = 0; hop < 8; hop++) {
      const reply = await routerChat(R, { ...R.router, messages: [
        { role: "system", content: sysInstr + "\nSly_data is deny-by-default; never ask for secrets or repeat any credential." },
        ...history,
      ], tools: [...uniqueTools.values()].map((t) => ({ type: t.type, function: t.function })), signal: ctx.signal }, ctx.signal, ctx.onDelta);
      if (reply.text) history.push({ role: "assistant", content: reply.text });
      if (!reply.toolCalls.length) return { text: reply.text, trace: R.trace, history };
      history.push({ role: "assistant", tool_calls: reply.toolCalls.map((t) => {
        const tc = { id: t.id, type: "function", function: { name: t.function.name, arguments: t.function.arguments } };
        if (t.extra_content) tc.extra_content = t.extra_content; // Gemini thought_signature must travel back with tool_calls
        return tc;
      }), content: reply.text || "" });
      for (const tc of reply.toolCalls) {
        let fn = {};
        try { fn = JSON.parse(tc.function.arguments || "{}"); } catch { fn = {}; }
        let result;
        const def = uniqueTools.get(tc.function.name);
        try {
          if (tc.function.name.startsWith("delegate_")) {
            const target = tc.function.name.slice("delegate_".length);
            result = await runNetwork(agents.get(target) ? { ...net, front_man: target } : net, fn.task ?? JSON.stringify(fn), { ...ctx, depth: depth + 1 });
            result = { answer: result.text };
          } else if (tc.function.name.startsWith("peer_")) {
            const ref = peerNameMap.get(tc.function.name) || tc.function.name.slice(5);
            const out = await loadPeer(ref, depth, fn.request || JSON.stringify(fn));
            result = { answer: out.text, network: ctx.label || "peer" };
          } else if (def && def.__mcp) {
            result = await mcpToolCall(def.__mcp.descriptor, def.__mcp.origin, def.__mcp.tool, fn);
          } else if (R.actions.has(tc.function.name)) {
            result = await runAction(tc.function.name, fn, ctx.origin);
          } else {
            result = { error: `no handler for tool ${tc.function.name}` };
          }
        } catch (e) {
          result = { error: `${e.code || "error"}: ${e.message}`, details: e.details || {} };
          trace({ type: "tool_error", tool: tc.function.name, code: e.code, message: e.message });
        }
        history.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
        ctx.onToolResult && ctx.onToolResult(tc.function.name, result);
      }
    }
    throw new AgentWebError(ERR.BUDGET, "over budget: agent loop exceeded 8 hops", {});
  }

  R.counters = { agents: 0, actions: 0, peers: 0, startedAt: R.now() };
  R.run = (net, input, ctx = {}) => {
    R.counters = { agents: 0, actions: 0, peers: 0, startedAt: R.now() };
    R.trace = [];
    return runNetwork(net, input, ctx);
  };
  R.mcpToolList = mcpToolList;
  R.originAllowed = originAllowed;
  return R;
}
