# Paid-Tool Scout

An [Open Agentic Web](https://github.com/cognizant-ai-labs/agentic-web) MVP Profile 0.3 site by Sipiteno Ltd.
Live: https://agents.sipiteno.com (dev preview on Vercel until DNS is set)

A visitor's in-browser agent finds the right paid API for a task across the
Sipiteno x402 catalog, shows the exact price, runs **free preview calls** as
grounded evidence, and can load peer agent sites after consent. It
demonstrates the challenge's two themes - **discovery** and **transactions** -
without ever executing a payment: paid endpoints are surfaced as price + link
only.

## The network

Two agents (`paid_tool_scout.network.json`, Neuro SAN data model):

- **scout** (front): understands the task, delegates evidence gathering,
  composes the recommendation with prices and preview evidence.
- **pricer**: runs the four grounded checks and searches the live catalog.

Grounded capabilities (all free, read-only):

| action | free preview endpoint | paid price (shown, never charged) |
|---|---|---|
| `crypto_price_lookup` | `/api/x402/crypto-price-preview` | $0.002 USDC on Base |
| `gas_fees_snapshot` | `/api/x402/gas-fees-preview` | $0.002 |
| `x402_price_benchmark` | `/api/x402/x402-price-benchmark-preview` | $0.003 |
| `seller_traction_benchmark` | `/api/x402/x402-seller-traction-benchmark-preview` | $0.002 |
| catalog MCP | `https://sipiteno.com/api/mcp-x402` (`search_apis`, `get_api`) | free discovery |

Peer networks (`links.json` + `peer_policy`): FactGate, Shutdown Clerk,
Agent Atlas - each loaded after per-origin consent, run locally in **your**
browser with **your** router.

## BYOK (bring your own key)

This site never pays for model calls and ships no default router. You pick an
OpenAI-compatible router base URL, a model, and your key. The key stays in
your browser (origin-scoped `localStorage`, deletable) and is attached **only**
to requests to the router you chose - never to peer sites, site actions, the
MCP server, URLs, prompts, traces, or analytics. Loaded peers inherit your
router; a peer manifest can never override it or receive the key.

## Runtime

`runtime/engine.js` is a compact, dependency-free implementation of the MVP
profile: network parse/validate (invalid networks, duplicate/missing agents,
bad refs), static composition-cycle detection, an agent loop over an
OpenAI-compatible router (streaming + tool calls + agent-to-agent
delegation), registered local site actions, MCP `tools/list` + `tools/call`
with consent, peer loading (links.json -> agent-manifest.json -> network.json,
exact-name match), execution budgets (agent invocations, actions, peer loads,
delegation depth, elapsed time), deny-by-default private context (`sly_data`,
named allow rules only), and typed visible errors:
`invalid_network`, `composition_cycle`, `over_budget`, `denied_origin`,
`consent_denied`, `key_missing`, `upstream_failure`.

## Conformance checks

The seven section-6 checks, with live evidence, are recorded in
[CHECKLOG.md](CHECKLOG.md).

## Run locally

```bash
npx serve .          # or any static file server
node tests/engine.test.mjs   # 19 runtime checks, no network needed
```

## Public files (spec 3.3)

- `/agent-manifest.json` - networks, front agents, router metadata, peer policy (CORS: `*`)
- `/paid_tool_scout.network.json` - resolved Neuro SAN network definition (CORS: `*`)
- `/links.json` - publisher-owned peer link bindings (CORS: `*`)

## Licence

MIT
