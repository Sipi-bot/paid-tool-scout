import { createRuntime, validateNetwork, detectCycles, AgentWebError } from "/runtime/engine.js";
import { actionMap, SITE_ACTIONS } from "/runtime/actions.js";

const $ = (id) => document.getElementById(id);
const chat = $("chat"), traceEl = $("trace");

// --- BYOK profile (localStorage, origin-scoped, deletable) ---
const PK = "scout.byok.profile";
function loadProfile() { try { return JSON.parse(localStorage.getItem(PK) || "null"); } catch { return null; } }
function saveProfile() {
  const p = { baseUrl: $("r-base").value.trim(), model: $("r-model").value.trim(), apiKey: $("r-key").value.trim(), requiresKey: true };
  localStorage.setItem(PK, JSON.stringify(p));
  $("r-state").textContent = `profile saved: ${p.baseUrl} / ${p.model}`;
}
function deleteProfile() { localStorage.removeItem(PK); $("r-key").value = ""; $("r-state").textContent = "profile deleted"; }
$("r-save").onclick = saveProfile; $("r-del").onclick = deleteProfile;
(function init() { const p = loadProfile(); if (p) { $("r-base").value = p.baseUrl; $("r-model").value = p.model; $("r-state").textContent = `profile saved: ${p.baseUrl} / ${p.model}`; } })();

function myRouter() {
  const p = loadProfile();
  const base = $("r-base").value.trim(), model = $("r-model").value.trim(), apiKey = $("r-key").value.trim() || (p && p.apiKey) || "";
  return { baseUrl: base, model, apiKey, requiresKey: true };
}

// --- UI helpers ---
function say(cls, text) { const d = document.createElement("div"); d.className = "msg " + cls; d.textContent = text; chat.appendChild(d); chat.scrollTop = chat.scrollHeight; return d; }
function showTrace(trace) {
  traceEl.textContent = (trace || []).map((t) => {
    const rest = Object.entries(t).filter(([k]) => k !== "at" && k !== "type").map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80)}`).join(" ");
    return `${new Date(t.at).toISOString().slice(11, 19)} ${t.type} ${rest}`;
  }).join("\n") || "idle";
}

// consent dialog (per-origin, session-scoped)
let consentResolver = null;
$("c-yes").onclick = () => { $("consent").close(); consentResolver(true); };
$("c-no").onclick = () => { $("consent").close(); consentResolver(false); };
async function askConsent({ origin, purpose }) {
  $("c-origin").textContent = origin; $("c-purpose").textContent = purpose;
  $("consent").showModal();
  return new Promise((r) => { consentResolver = r; });
}

// publisher links.json loaded at boot; user overrides live in localStorage only
fetch("/links.json").then(r => r.json()).then(j => { window.__links = j; }).catch(() => { window.__links = { networks: {} } });

function makeRuntime(router) {
  return createRuntime({
    actions: actionMap(),
    links: { networks: (window.__links && window.__links.networks) || {} },
    peerPolicy: { allowed_origins: ["https://factgate.vercel.app", "https://shutdown-clerk.pages.dev", "https://agent-atlas-phi.vercel.app"] },
    router,
    consent: askConsent,
    onTrace: () => showTrace(rt && rt.trace),
    slyData: { demo_marker: "scout-session" }, // deny-by-default: NOT forwarded to peers (allow-list is empty)
    allowedSlyFields: [],
    budget: { max_agent_invocations: 24, max_action_calls: 12, max_peer_loads: 2, max_depth: 4, max_elapsed_ms: 120000 },
  });
}

let rt = null, aborter = null;
async function run(netInput) {
  chat.querySelectorAll(".msg.err,.msg.warn,.msg.ok").forEach(n => n.remove());
  rt = makeRuntime(myRouter());
  aborter = new AbortController();
  $("go").disabled = true; $("stop").disabled = false;
  const live = say("bot", "working…");
  let first = true;
  try {
    const out = await rt.run(window.__net, netInput, {
      signal: aborter.signal,
      onDelta: (d) => { if (first) { live.textContent = ""; first = false; } live.textContent += d; showTrace(rt.trace); },
      onToolResult: (name, result) => { showTrace(rt.trace); if (result && result.error) say("warn", `tool ${name} reported: ${JSON.stringify(result).slice(0, 240)}`); else say("note", `· ${name} ok: ${JSON.stringify(result).slice(0, 200)}…`); },
    });
    if (first) live.textContent = out.text || "(empty reply)";
    showTrace(out.trace);
    say("ok", "done - trace above shows every origin contacted, consent decision and call. No key left your browser.");
  } catch (e) {
    live.remove();
    if (e instanceof AgentWebError) say("err", `visible error [${e.code}] ${e.message}${Object.keys(e.details).length ? " · " + JSON.stringify(e.details) : ""}`);
    else say("err", String(e.message || e));
    showTrace(rt ? rt.trace : []);
  } finally {
    $("go").disabled = false; $("stop").disabled = true;
  }
}

$("go").onclick = () => { const q = $("q").value.trim(); if (!q) return; say("user", q); $("q").value = ""; run(q); };
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") $("go").onclick(); });
$("stop").onclick = () => aborter && aborter.abort();
document.querySelectorAll(".demo-q").forEach((b) => b.onclick = () => { $("q").value = b.dataset.q; $("go").onclick(); });

// load our own network for normal runs
fetch("/paid_tool_scout.network.json").then(r => r.json()).then(j => { window.__net = j; validateNetwork(j); detectCycles(j); say("note", "network paid_tool_scout loaded and validated (2 agents: scout -> pricer, 4 free-preview actions + catalog MCP)."); });

// --- conformance demo buttons: real scenarios, visible typed errors ---
$("d-invalid").onclick = () => {
  try { validateNetwork({ metadata: {}, tools: [{ name: "a" }, { name: "a" }], front_man: "ghost" }); say("warn", "unexpectedly valid"); }
  catch (e) { say("err", `visible error [${e.code}] ${e.message} · ${JSON.stringify(e.details)}`); }
};
$("d-cycle").onclick = () => {
  const cyc = { metadata: { description: "x" }, tools: [
    { name: "a", function: { description: "x" }, tools: ["b"] },
    { name: "b", function: { description: "x" }, tools: ["a"] },
  ], front_man: "a" };
  try { detectCycles(cyc); say("warn", "unexpectedly acyclic"); }
  catch (e) { say("err", `visible error [${e.code}] ${e.message}`); }
};
$("d-budget").onclick = async () => {
  const { createRuntime } = await import("/runtime/engine.js");
  const rr = makeRuntime(myRouter());
  rr.budget.max_agent_invocations = 0; // nothing left to spend
  try {
    const small = { metadata: { description: "x" }, tools: [{ name: "a", function: { description: "x" }, instructions: "noop", tools: [] }], front_man: "a" };
    await rr.run(small, "go");
    say("warn", "unexpectedly under budget");
  } catch (e) { say("err", `visible error [${e.code}] ${e.message}`); }
};
$("d-origin").onclick = async () => {
  const rr = makeRuntime(myRouter());
  // a real, listed agentic site - but its origin is NOT in our peer_policy
  const small = { metadata: { description: "x" }, tools: [{ name: "a", function: { description: "x" }, instructions: "try the peer once and report exactly what happens", tools: ["https://bacajelas-agentic.web.app/bacajelas"] }], front_man: "a" };
  try {
    await rr.run(small, "ask the peer", {
      onToolResult: (name, result) => {
        if (result && result.error) say("err", `visible error from ${name}: ${result.error} · origin https://bacajelas-agentic.web.app is not in peer_policy.allowed_origins`);
      },
    });
    const t = rr.trace.find((x) => x.type === "tool_error" && x.code === "denied_origin");
    if (t) say("err", `visible error [denied_origin] origin https://bacajelas-agentic.web.app is not in peer_policy.allowed_origins - no request was sent to it`);
    else say("warn", "no denied_origin observed");
  } catch (e) { say("err", `visible error [${e.code}] ${e.message}`); }
};
