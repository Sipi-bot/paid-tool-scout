// tests/gemini-parallel.test.mjs - Gemini OpenAI-compat stream quirks:
// parallel tool calls arrive WITHOUT index (keyed by unique id) and carry
// extra_content.google.thought_signature that MUST be echoed back with the
// assistant tool_calls on the next turn. Regression tests for the 16 Dec bugs.
import { createRuntime } from "../runtime/engine.js";

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("FAIL:", n); } };

const enc = new TextEncoder();
function sseResponse(chunks) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = enc.encode(lines);
  return {
    ok: true,
    body: { getReader: async () => ({
      read: async () => ({ done: false, value: bytes.slice(0) }),
      // single read returns the whole payload once
    }) },
  };
}
// make the reader yield once then done
function once(bytes) {
  let sent = false;
  return { read: async () => { if (sent) return { done: true }; sent = true; return { done: false, value: bytes }; } };
}
function sse(chunks) {
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(lines);
  return { ok: true, status: 200, body: { getReader: () => once(bytes) } };
}

const NET = {
  metadata: { description: "gemini quirk net" },
  tools: [{ name: "front", function: { description: "f" }, instructions: "use the action then answer", tools: ["do_read"] }],
  front_man: "front",
};

const actions = new Map([["do_read", {
  name: "do_read", purpose: "read", effect: "read",
  input_schema: { type: "object", properties: { q: { type: "string" } } },
  handler: (origin, args) => ({ ok: true, q: args.q }),
}]]);

const SIG_A = { google: { thought_signature: "sigA" } };
const SIG_B = { google: { thought_signature: "sigB" } };

// Round 1: two parallel tool calls, unique ids, NO index, names split across chunks,
// extra_content attached to both id-chunk and name-chunk (as Gemini sends).
const round1 = [
  { choices: [{ delta: { tool_calls: [{ id: "callA", type: "function", function: { name: "do_", arguments: "" }, extra_content: SIG_A }] } }] },
  { choices: [{ delta: { tool_calls: [{ id: "callA", type: "function", function: { name: "read", arguments: "" } }] } }] },
  { choices: [{ delta: { tool_calls: [{ id: "callA", type: "function", function: { arguments: `{"q":"a"}` } }] } }] },
  { choices: [{ delta: { tool_calls: [{ id: "callB", type: "function", function: { name: "do_read" }, extra_content: SIG_B }] } }] },
  { choices: [{ delta: { tool_calls: [{ id: "callB", type: "function", function: { arguments: `{"q":"b"}` } }] } }] },
];

let round2Body = null;
const round2 = [{ choices: [{ delta: { content: "done" } }] }];

let callN = 0;
const fetchMock = async (url, init) => {
  if (String(url).endsWith("/chat/completions")) {
    callN++;
    if (callN === 1) return sse(round1);
    round2Body = JSON.parse(init.body);
    return sse(round2);
  }
  throw new Error("unexpected fetch " + url);
};

const rt = createRuntime({
  actions,
  router: { baseUrl: "https://example.test/v1beta/openai", model: "gemini-3.5-flash-lite", apiKey: "k", requiresKey: true },
  fetchImpl: fetchMock,
});

const out = await rt.run(NET, "do both", {});
ok("run finished", typeof out.text === "string");
ok("second round happened", callN === 2);
ok("final text", out.text === "done");

// --- bug a): parallel calls keyed by id, not merged into slot 0 ---
const r1 = round2Body.messages.find((m) => m.role === "assistant" && m.tool_calls);
ok("assistant tool_calls in next request", !!r1);
ok("two separate calls", r1.tool_calls.length === 2);
ok("no concatenated names", r1.tool_calls.every((t) => t.function.name === "do_read"));
ok("call ids preserved", r1.tool_calls.map((t) => t.id).join(",") === "callA,callB");
ok("args split correctly", r1.tool_calls[0].function.arguments === `{"q":"a"}` && r1.tool_calls[1].function.arguments === `{"q":"b"}`);

// --- bug b): extra_content.thought_signature echoed back ---
ok("sigA travels back", JSON.stringify(r1.tool_calls[0].extra_content || {}) === JSON.stringify(SIG_A));
ok("sigB travels back", JSON.stringify(r1.tool_calls[1].extra_content || {}) === JSON.stringify(SIG_B));

// --- tool results still keyed by call id ---
const toolMsgs = round2Body.messages.filter((m) => m.role === "tool");
ok("two tool results", toolMsgs.length === 2);
ok("results match call ids", toolMsgs.map((m) => m.tool_call_id).join(",") === "callA,callB");

// --- OpenAI-style index still works (no id, index only) ---
const idxChunks = [
  { choices: [{ delta: { tool_calls: [{ index: 0, type: "function", function: { name: "do_read", arguments: "" } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, type: "function", function: { arguments: `{"q":"x"}` } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 1, type: "function", function: { name: "do_read", arguments: `{"q":"y"}` } }] } }] },
];
let idxBody = null;
let n = 0;
const fetchMock2 = async (url, init) => {
  if (String(url).endsWith("/chat/completions")) {
    n++;
    if (n === 1) return sse(idxChunks);
    idxBody = JSON.parse(init.body);
    return sse([{ choices: [{ delta: { content: "ok" } }] }]);
  }
  throw new Error("unexpected");
};
const rt2 = createRuntime({
  actions,
  router: { baseUrl: "https://example.test/v1", model: "gpt-test", apiKey: "k", requiresKey: true },
  fetchImpl: fetchMock2,
});
await rt2.run(NET, "go", {});
const m2 = idxBody.messages.find((m) => m.role === "assistant" && m.tool_calls);
ok("indexed calls stay separate", m2.tool_calls.length === 2);
ok("indexed no stray extra_content", m2.tool_calls.every((t) => !t.extra_content));

console.log(`PASS: ${pass} FAIL: ${fail}`);
process.exit(fail ? 1 : 0);
