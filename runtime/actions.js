// actions.js - site-registered local actions for paid-tool scout.
// Every action calls a FREE preview endpoint on this origin (same-origin, no
// payment ever executes). The preview response itself states what the paid
// call would cost ("would_charge" + "decision"), which is how the scout shows
// a price + link for the paid call without ever making one.
// Effect classification: all "read" - no writes, no irreversible operations.

const BASE = ""; // same-origin

async function previewJson(slug, params) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${BASE}/api/x402/${slug}-preview?${qs}`, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`preview ${slug} HTTP ${res.status}`);
  return res.json();
}

export const SITE_ACTIONS = [
  {
    name: "crypto_price_lookup",
    purpose: "Get a live crypto price snapshot (symbol, USD price, 24h change, volume) from the Sipiteno catalog. Free preview; the paid call would cost $0.002 - shown, never executed.",
    input_schema: {
      type: "object",
      properties: { symbol: { type: "string", description: "token symbol, e.g. BTC, ETH" } },
      required: ["symbol"],
    },
    effect: "read",
    paid_endpoint: "https://sipiteno.com/api/x402/crypto-price",
    paid_price_label: "$0.002 USDC on Base",
    async handler(_origin, args) {
      const d = await previewJson("crypto-price", { symbol: String(args.symbol || "BTC").toUpperCase() });
      return { ...d.result, preview: d.preview, paid_price: d.decision, paid_link: this.paid_endpoint };
    },
  },
  {
    name: "gas_fees_snapshot",
    purpose: "Current gas price and simple transfer cost estimates for Ethereum and L2 chains. Free preview; the paid call would cost $0.002 - shown, never executed.",
    input_schema: { type: "object", properties: {}, required: [] },
    effect: "read",
    paid_endpoint: "https://sipiteno.com/api/x402/gas-fees",
    paid_price_label: "$0.002 USDC on Base",
    async handler(_origin, _args) {
      const d = await previewJson("gas-fees", {});
      return { ...d.result, preview: d.preview, paid_price: d.decision, paid_link: this.paid_endpoint };
    },
  },
  {
    name: "x402_price_benchmark",
    purpose: "Benchmark a proposed x402 API price against 292+ live catalog prices (median, quartiles, position). Free preview; the paid call would cost $0.003 - shown, never executed.",
    input_schema: {
      type: "object",
      properties: { price: { type: "number", description: "proposed price in USDC" } },
      required: ["price"],
    },
    effect: "read",
    paid_endpoint: "https://sipiteno.com/api/x402/x402-price-benchmark",
    paid_price_label: "$0.003 USDC on Base",
    async handler(_origin, args) {
      const d = await previewJson("x402-price-benchmark", { price: args.price });
      return { ...d.result, preview: d.preview, paid_price: d.decision, paid_link: this.paid_endpoint };
    },
  },
  {
    name: "seller_traction_benchmark",
    purpose: "Benchmark an x402 seller's month against State of Agents 2026 data: real-buying rule (3+ unfunded buyers), $100-club gap, buyer target. Free preview; the paid call would cost $0.002 - shown, never executed.",
    input_schema: {
      type: "object",
      properties: {
        monthly_gross_usdc: { type: "number" },
        distinct_paying_wallets: { type: "integer" },
        top_buyer_share_pct: { type: "number" },
        months_active: { type: "integer" },
      },
      required: ["monthly_gross_usdc", "distinct_paying_wallets", "top_buyer_share_pct", "months_active"],
    },
    effect: "read",
    paid_endpoint: "https://sipiteno.com/api/x402/x402-seller-traction-benchmark",
    paid_price_label: "$0.002 USDC on Base",
    async handler(_origin, args) {
      const d = await previewJson("x402-seller-traction-benchmark", args);
      const r = d.result || d;
      return { verdict: r.verdict, club_gap_usd: r.club_gap_usd, buyers_needed_for_club_at_avg: r.buyers_needed_for_club_at_avg, money_note: r.money_note, action: r.action, preview: true, paid_price: d.decision, paid_link: this.paid_endpoint };
    },
  },
];

// MCP descriptor for the same catalog over our own MCP server (CORS open).
// The engine asks consent, lists tools, and may call the MCP side too.
export const MCP_DESCRIPTOR = { url: "https://sipiteno.com/api/mcp-x402", tools: ["search_apis", "get_api"] };

export function actionMap() { return new Map(SITE_ACTIONS.map((a) => [a.name, a])); }
