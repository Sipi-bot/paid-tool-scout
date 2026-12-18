# Conformance check log - Open Agentic Web MVP Profile 0.3, section 6

Spec re-pulled 16 Dec 2026: docs/worldwide_agentic_web_mvp_spec.md (MVP Profile 0.3, 18 Nov 2026).
Site: https://agents-sipiteno.vercel.app (production; agents.sipiteno.com aliases once the CNAME is added)
Repo: https://github.com/Sipi-bot/paid-tool-scout (MIT)

Reproduce any check: `node tests/live-verify.mjs` (against the live site, no key needed - the router is a scripted stand-in; the engine is the same code the browser page runs) and `node tests/engine.test.mjs` (19 checks).

| # | Check (spec section 6) | Result | Evidence |
|---|---|---|---|
| 1 | Publish a two-agent HOCON network and a manifest from an ordinary HTTPS web host | PASS | `GET /agent-manifest.json` (CORS `access-control-allow-origin: *`) lists network `paid_tool_scout`, `front_man: "scout"`, hocon `/paid_tool_scout.network.json`; the network defines agents `scout` + `pricer` and passes `validateNetwork` + `detectCycles` after a cross-origin fetch. Static Vercel hosting, no server code. |
| 2 | Load and run that network in a browser; demonstrate the BYOK path | PASS | `live-verify.mjs` loads the live network into this runtime and runs it end-to-end (delegation -> pricer -> answer). BYOK: the page's panel stores router/model/key in origin-scoped localStorage (deletable); unit tests prove a missing key stops with `key_missing` before any model call and a present key is attached only to `/chat/completions` requests. |
| 3 | Call an internal agent and at least one grounded capability (MCP or registered local site action) | PASS | Scripted run: front `scout` called `delegate_pricer`; `pricer` ran local site action `crypto_price_lookup` -> live `GET /api/x402/crypto-price-preview?symbol=BTC` (200, `preview:true`, `charged:false`, paid price shown from `decision`). MCP baseline: `tools/list` on `https://sipiteno.com/api/mcp-x402` (CORS `*`) returned the live catalog tools (`preflight`, `trust_check`, `fx_rate`, ...). |
| 4 | After user approval, load an exact named network from a second origin and run it locally | PASS | `links.json` maps `factgate` -> `https://factgate.vercel.app/factgate`; runtime fetched `factgate.vercel.app/agent-manifest.json`, matched the name exactly, fetched `factgate.network.json`, validated it, and ran it locally in the caller's runtime. Consent dialog records origin + purpose, approved=true traced, session-scoped. |
| 5 | When a user key is active, the second site never receives it and cannot change the caller's router | PASS | Unit suite: key appears only in router requests' Authorization header; every peer/action/MCP fetch carries no auth header. Peer inherits the caller's router object; peer manifest router metadata is never read as configuration. |
| 6 | Private context absent at the peer unless explicitly allowed | PASS | `sly_data` deny-by-default: the runtime carries `secret_field` locally; the peer-invocation trace shows `sly_data forwarded: []` (allow-list is empty), so no private field crossed the network boundary. |
| 7 | Stop an invalid network, a composition cycle, an over-budget request, and a denied origin with visible errors | PASS | Typed errors surfaced to the UI as visible cards: `invalid_network` (duplicate agents, missing front, bad tool refs), `composition_cycle` (a->b->a detected statically), `over_budget` (agent-invocation budget 0 -> `over budget: agent calls used 0 of 0`), `denied_origin` (unlisted origin -> visible tool_error, and NO request was sent to the denied origin). Demo buttons on the page run all four live. |

## Additional section-5 conformance notes

- Fail closed: unknown tools, denied origins, and unresolvable links produce typed errors and never execute.
- Observable execution: the page renders a full trace (router, contacted origins, consent decisions, action calls, errors) without exposing secrets.
- Consent: per-origin, per-purpose dialog, remembered per-origin for the tab session only.
- CSP: `default-src 'self'; script-src 'self'; ... connect-src 'self' https:` - no third-party scripts on the page.

Recorded: 16 Dec 2026, by OpenBot (build lane), against the production deployment.

## 2026-12-18 Stage 1 conformance (official check_site.mjs, check_version 1.0.0)
- Full validator result: **PASS** ("The files and the page meet the Stage 1 criteria"). Two info notes: real model request skipped because CONFORMANCE_GROQ_API_KEY was not set in the local run (judges run it with their key), and page.asks info (no irreversible actions).
- Fixes made for this pass:
  1. paid_tool_scout.network.json: added link_slots {factgate, shutdown_clerk, agent_atlas}; pricer MCP dict now lists real tool names (search_apis, get_api, crypto_price, gas_fees, x402_price_benchmark, x402_seller_traction_benchmark) instead of bare string refs the reference runtime could not resolve.
  2. agent-manifest.json: added top-level allowed_peers (sipiteno.com + 3 peer origins) - the reference runtime ignores peer_policy unless mode is open.
  3. index.html: chat input now has aria-label "Ask the scout a message" + "Ask..." placeholder, send button aria-label "Send" - the page driver's message-box scorer found no message field before, pressed Run scout with an empty box, and no model request went out.
- Reproduce: clone cognizant-ai-labs/agentic-web, `node conformance/check_site.mjs https://agents-sipiteno.vercel.app` (full run needs local Chrome).
- Commits: 83084f9 (network/manifest), 5134e74 (page semantics).
