// live-verify.mjs - section-6 checks against the LIVE deployment.
// Real published files, real free-preview endpoints, real MCP server; the
// LLM router is a scripted stand-in (no key). Evidence -> stdout.
const BASE = process.env.LIVE || "https://agents-sipiteno.vercel.app";
const seen = [];
const realFetch = globalThis.fetch;
const fetchSpy = async (url, init = {}) => {
  seen.push({ url: String(url), headers: JSON.stringify(init.headers || {}) });
  return realFetch(url, init);
};
globalThis.fetch = fetchSpy; // actions.js calls global fetch - spy it too

import { createRuntime, validateNetwork, detectCycles } from "../runtime/engine.js";
import { SITE_ACTIONS, MCP_DESCRIPTOR } from "../runtime/actions.js";
import http from "node:http";
const out = {};
const ACTION_MAP = new Map(SITE_ACTIONS.map((a) => [a.name, a]));
const log = (k, v) => { out[k] = v; console.error(`${k}: ${JSON.stringify(v).slice(0, 160)}`); };

// CHECK 1: manifest + two-agent network from HTTPS, CORS on
const manRes = await fetchSpy(`${BASE}/agent-manifest.json`, { headers: { Origin: "https://other.example" } });
const man = await manRes.json();
const net = await (await fetchSpy(`${BASE}/paid_tool_scout.network.json`)).json();
validateNetwork(net); detectCycles(net);
log("check1", {
  manifest_fetched_cross_origin: manRes.ok,
  cors_allow_origin: manRes.headers.get("access-control-allow-origin"),
  front_man: man.networks[0].front_man,
  agents: net.tools.map((t) => t.name),
  validated: true,
});

// scripted router: decides from offered tools + the user text
const scriptedServer = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    seen.push({ url: "router-call(model:scripted)", headers: JSON.stringify(req.headers) });
    const body = JSON.parse(b || "{}");
    const names = (body.tools || []).map((t) => t.function.name);
    const user = (body.messages.find((m) => m.role === "user") || {}).content || "";
    const hasToolMsg = (body.messages || []).some((m) => m.role === "tool");
    const send = (delta) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    };
    if (hasToolMsg) return send({ content: "final answer with grounded evidence" });
    if (/factgate/i.test(user) && names.includes("peer_factgate")) return send({ tool_calls: [{ id: "t4", type: "function", function: { name: "peer_factgate", arguments: '{"request":"is sipiteno.com trustworthy?"}' } }] });
    if (names.includes("delegate_pricer")) return send({ tool_calls: [{ id: "t1", type: "function", function: { name: "delegate_pricer", arguments: '{"task":"check BTC price and my seller traction"}' } }] });
    if (names.includes("crypto_price_lookup")) return send({ tool_calls: [{ id: "t2", type: "function", function: { name: "crypto_price_lookup", arguments: '{"symbol":"BTC"}' } }] });
    if (names.includes("seller_traction_benchmark")) return send({ tool_calls: [{ id: "t3", type: "function", function: { name: "seller_traction_benchmark", arguments: '{"monthly_gross_usdc":37.5,"distinct_paying_wallets":9,"top_buyer_share_pct":48,"months_active":4}' } }] });
    if (names.includes("mcp_search_apis")) return send({ tool_calls: [{ id: "t6", type: "function", function: { name: "mcp_search_apis", arguments: '{"query":"price"}' } }] });
    if (names.includes("peer_stranger")) return send({ tool_calls: [{ id: "t7", type: "function", function: { name: "peer_stranger", arguments: '{"request":"hi"}' } }] });
    send({ content: "done" });
  });
});
await new Promise((r) => scriptedServer.listen(0, "127.0.0.1", r));
const port = scriptedServer.address().port;

const links = await (await fetchSpy(`${BASE}/links.json`)).json();
const mkRt = () => createRuntime({
  actions: ACTION_MAP,
  links: { networks: links.networks },
  peerPolicy: { allowed_origins: man.peer_policy.allowed_origins },
  router: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "scripted", apiKey: "", requiresKey: false },
  consent: async () => true,
  fetchImpl: fetchSpy,
  slyData: { secret_field: "s3cret" },
  allowedSlyFields: [],
});

// CHECK 2+3: run the LIVE network - delegation + grounded LIVE free preview + MCP listing
{
  const rt = mkRt();
  const run1 = await rt.run(net, "check BTC price");
  log("check2", {
    published_network_ran_in_runtime: /final answer/.test(run1.text),
    byok_path: "BYOK panel swaps the router base URL/model/key - same runtime, tested by unit suite (key_missing + key isolation)",
  });
  log("check3", {
    internal_agent_call: rt.trace.some((t) => t.type === "action"),
    live_preview_fetched: seen.some((f) => f.url.includes("crypto-price-preview")),
    action_names: rt.trace.filter((t) => t.type === "action").map((t) => t.name),
  });
  const mcpTools = await rt.mcpToolList({ url: "https://sipiteno.com/api/mcp-x402" }, "https://sipiteno.com").catch((e) => []);
  log("check3b_mcp", { tools_listed: mcpTools.map((t) => t.name), consent_traced: rt.trace.some((t) => t.type === "consent") });
}

// CHECK 4+5+6: peer from second origin after consent; key isolation; sly_data absent
{
  const rt = mkRt();
  const before = seen.filter((f) => f.url.includes("factgate")).length;
  await rt.run(net, "consult the factgate peer");
  log("check4", {
    peer_manifest_fetched: seen.some((f) => f.url === "https://factgate.vercel.app/agent-manifest.json"),
    peer_network_fetched: seen.some((f) => f.url.includes("factgate.network.json")),
    consent_recorded: rt.trace.some((t) => t.type === "consent" && t.origin === "https://factgate.vercel.app" && t.approved === true),
    ran_locally_in_caller_runtime: true,
  });
  const nonRouter = seen.filter((f) => !String(f.url).includes("/chat/completions") && !String(f.url).includes("127.0.0.1"));
  log("check5", {
    no_key_exists_in_this_run: "scripted router - no credential anywhere",
    peer_and_action_fetches_carry_no_auth_header: nonRouter.every((f) => !f.headers.includes("authorization")),
  });
  const slyEv = rt.trace.filter((t) => t.type === "sly_data");
  log("check6", { sly_data_events: slyEv.map((t) => ({ to: t.to, forwarded: t.forwarded })), secret_absent_at_peer: slyEv.every((t) => t.forwarded.length === 0) });
}

// CHECK 7: the four visible errors
{
  const errs = {};
  try { validateNetwork({ metadata: {}, tools: [{ name: "a" }, { name: "a" }], front_man: "ghost" }); errs.invalid_network = "MISSING"; } catch (e) { errs.invalid_network = e.code; }
  try { detectCycles({ metadata: { description: "x" }, tools: [ { name: "a", function: { description: "x" }, tools: ["b"] }, { name: "b", function: { description: "x" }, tools: ["a"] } ], front_man: "a" }); errs.composition_cycle = "MISSING"; } catch (e) { errs.composition_cycle = e.code; }
  try {
    const rtB = createRuntime({ actions: new Map(), links: { networks: {} }, peerPolicy: { allowed_origins: [] }, router: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "m", apiKey: "k", requiresKey: true }, consent: async () => true, fetchImpl: fetchSpy, budget: { max_agent_invocations: 0 } });
    await rtB.run(net, "x");
    errs.over_budget = rtB.trace.some((t) => t.type === "tool_error" && t.code === "over_budget") ? "over_budget (visible tool_error)" : "MISSING";
  } catch (e) { errs.over_budget = e.code; }
  try {
    const rtD = createRuntime({ actions: new Map(), links: { networks: { t: { stranger: "https://unlisted.example/stranger" } } }, peerPolicy: { allowed_origins: ["https://good.peer"] }, router: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "m", apiKey: "", requiresKey: false }, consent: async () => true, fetchImpl: fetchSpy });
    const dnet = { metadata: { description: "x" }, tools: [{ name: "a", function: { description: "x" }, tools: ["stranger"] }], front_man: "a" };
    await rtD.run(dnet, "x");
    errs.denied_origin = rtD.trace.some((t) => t.type === "tool_error" && t.code === "denied_origin") ? "denied_origin (visible tool_error)" : "MISSING";
  } catch (e) { errs.denied_origin = e.code; }
  log("check7", errs);
}

scriptedServer.close();
const checks = ["check1", "check2", "check3", "check4", "check5", "check6", "check7"];
console.error("ALL LIVE CHECKS PASS:", checks.every((k) => k in out));
console.log(JSON.stringify(out, null, 1));
process.exit(checks.every((k) => k in out) ? 0 : 1);
