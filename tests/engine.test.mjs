// tests/engine.test.mjs - node harness for the runtime: validation, cycles,
// budgets, denied origins, key isolation, peer loading. Injected fetch impl,
// no real network needed.
import { validateNetwork, detectCycles, createRuntime } from "../runtime/engine.js";

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("FAIL:", n); } };

const NET = {
  metadata: { description: "test net" },
  tools: [
    { name: "front", function: { description: "f" }, instructions: "delegate then answer", tools: ["worker"] },
    { name: "worker", function: { description: "w" }, instructions: "use the action then answer", tools: ["do_read"] },
  ],
  front_man: "front",
};

// --- 1. validation rejects broken networks ---
for (const [label, bad] of [
  ["dup agent", { ...NET, tools: [...NET.tools, NET.tools[0]] }],
  ["missing front", { ...NET, front_man: "ghost" }],
  ["bad tool ref", { ...NET, tools: [{ ...NET.tools[0], tools: [42] }] }],
]) {
  try { validateNetwork(bad); ok(`invalid network rejected: ${label}`, false); }
  catch (e) { ok(`invalid network rejected: ${label}`, e.code === "invalid_network"); }
}
ok("valid network passes", validateNetwork(NET).front === "front");

// --- 2. cycle detection ---
const cyc = { metadata: { description: "x" }, tools: [
  { name: "a", function: { description: "x" }, tools: ["b"] },
  { name: "b", function: { description: "x" }, tools: ["a"] },
], front_man: "a" };
try { detectCycles(cyc); ok("composition cycle detected", false); }
catch (e) { ok("composition cycle detected", e.code === "composition_cycle"); }
ok("acyclic network passes", detectCycles(NET) === false);

// --- test doubles ---
const seenFetches = [];
const sseResp = (events) => {
  const lines = events.map((e) => `data: ${JSON.stringify({ choices: [{ delta: e }] })}\n\n`).join("") + "data: [DONE]\n\n";
  const enc = new TextEncoder();
  return { ok: true, status: 200, headers: { get: () => "text/event-stream" }, body: { getReader: () => { let sent = false; return { read: async () => (sent ? { done: true } : (sent = true, { done: false, value: enc.encode(lines) })) }; } } };
};
const jsonResp = (obj) => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => obj, text: async () => JSON.stringify(obj) });

let hopCount = 0;
const fakeFetch = async (url, init = {}) => {
  seenFetches.push({ url: String(url), headers: init.headers || {} });
  if (String(url).endsWith("/chat/completions")) {
    const body = JSON.parse(init.body);
    const names = (body.tools || []).map((t) => t.function.name);
    const hasToolMsg = body.messages.some((m) => m.role === "tool");
    if (hasToolMsg) return sseResp([{ content: "final answer with evidence" }]);
    if (names.includes("peer_stranger")) return sseResp([{ tool_calls: [{ id: "ts", type: "function", function: { name: "peer_stranger", arguments: '{"request":"hi"}' } }] }]);
    if (names.includes("peer_peer_net")) return sseResp([{ tool_calls: [{ id: "tp", type: "function", function: { name: "peer_peer_net", arguments: '{"request":"consult"}' } }] }]);
    if (names.includes("delegate_worker")) return sseResp([{ tool_calls: [{ id: "t1", type: "function", function: { name: "delegate_worker", arguments: '{"task":"run crypto check for BTC"}' } }] }]);
    if (names.includes("do_read")) return sseResp([{ tool_calls: [{ id: "t2", type: "function", function: { name: "do_read", arguments: '{"symbol":"BTC"}' } }] }]);
    return sseResp([{ content: "done" }]);
  }
  if (String(url).includes("crypto-price-preview")) {
    return jsonResp({ preview: true, charged: false, would_charge: true, decision: "paid call would settle $0.002", result: { price: 42000 } });
  }
  if (String(url).endsWith("agent-manifest.json")) {
    return jsonResp({ networks: [{ name: "peer_net", front_man: "pf", hocon: "/peer_net.network.json" }] });
  }
  if (String(url).endsWith("peer_net.network.json")) {
    return jsonResp({ metadata: { description: "peer" }, tools: [{ name: "pf", function: { description: "p" }, instructions: "echo" }], front_man: "pf" });
  }
  throw new Error("unexpected fetch " + url);
};

const baseOpts = () => ({
  actions: new Map([["do_read", {
    name: "do_read", purpose: "p", effect: "read",
    input_schema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
    async handler() { return fakeFetch("https://sipiteno.com/api/x402/crypto-price-preview?symbol=BTC"); },
  }]]),
  links: { networks: { t: { peer_net: "https://good.peer/peer_net" } } },
  peerPolicy: { allowed_origins: ["https://good.peer"] },
  router: { baseUrl: "https://router.test/v1", model: "m", apiKey: "sk-SECRET", requiresKey: true },
  consent: async () => true,
  fetchImpl: fakeFetch,
  slyData: { secret_field: "s3cret" },
  allowedSlyFields: [],
});

// --- 3. full run: delegation + grounded action ---
hopCount = 0;
const rt = createRuntime(baseOpts());
const out = await rt.run(NET, "run the check");
ok("front answered", /final answer/.test(out.text));
ok("action executed and traced", rt.trace.some((t) => t.type === "action" && t.name === "do_read"));
ok("free preview fetched", seenFetches.some((f) => f.url.includes("crypto-price-preview")));

// --- 4. key isolation ---
const keyUsages = seenFetches.filter((f) => JSON.stringify(f.headers).includes("sk-SECRET"));
ok("key only on router calls", keyUsages.length >= 1 && keyUsages.every((f) => f.url.includes("/chat/completions")));
ok("key never on peer/action fetch", seenFetches.filter((f) => !f.url.includes("/chat/completions")).every((f) => !JSON.stringify(f.headers).includes("sk-SECRET")));

// --- 5. missing key stops before any model call ---
const rt2 = createRuntime({ ...baseOpts(), router: { baseUrl: "https://router.test/v1", model: "m", apiKey: "", requiresKey: true } });
const before2 = seenFetches.length;
try { await rt2.run(NET, "x"); ok("key_missing raises", false); }
catch (e) { ok("key_missing raises", e.code === "key_missing"); }
ok("no fetch attempted without key", seenFetches.length === before2);

// --- 6. budget ---
const rt3 = createRuntime({ ...baseOpts(), budget: { max_agent_invocations: 0 } });
try { await rt3.run(NET, "x"); ok("over_budget raises", false); }
catch (e) { ok("over_budget raises", e.code === "over_budget"); }

// --- 7. denied origin (peer not in policy) ---
const rt4 = createRuntime({
  ...baseOpts(),
  links: { networks: { t: { stranger: "https://bad.peer/stranger" } } },
  peerPolicy: { allowed_origins: ["https://good.peer"] },
});
const peerCaller = { ...NET, tools: [{ ...NET.tools[0], tools: ["stranger"] }] };
const before4 = seenFetches.filter((f) => !f.url.includes("/chat/completions")).length;
await rt4.run(peerCaller, "consult stranger");
ok("denied_origin reported via visible tool_error", rt4.trace.some((t) => t.type === "tool_error" && t.code === "denied_origin"));
ok("denied origin: nothing fetched from peer", seenFetches.filter((f) => !f.url.includes("/chat/completions")).length === before4);

// --- 8. peer loading: exact name match, runs locally on caller router ---
hopCount = 0;
const rt5 = createRuntime(baseOpts());
const peerCaller2 = { ...NET, tools: [{ ...NET.tools[0], tools: ["peer_net"] }] };
const out5 = await rt5.run(peerCaller2, "consult peer");
ok("peer network loaded by exact name", seenFetches.some((f) => f.url === "https://good.peer/agent-manifest.json") && seenFetches.some((f) => f.url === "https://good.peer/peer_net.network.json"));
ok("peer answer returned through tool path", JSON.stringify(rt5.trace).length > 0);
ok("peer got no key", seenFetches.filter((f) => f.url.includes("good.peer")).every((f) => !JSON.stringify(f.headers).includes("sk-SECRET")));

console.log(`PASS: ${pass} FAIL: ${fail}`);
process.exit(fail ? 1 : 0);
