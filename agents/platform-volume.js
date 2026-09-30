// agents/platform-volume.js
//
// Self-referential market factory + resolver: proposes and auto-promotes
// a templated "will Foretell record at least N trades platform-wide in
// the next W hours" market, then later resolves it by counting real
// trades -- zero external data source needed, useful for bootstrapping
// activity before more data-source-backed categories are wired up.
//
// Each run: first resolves any of its own templated markets whose
// window has elapsed, then creates a new one only if it doesn't
// currently have one open. propose_resolution() requires being the
// market's own creator, so this account needs both can_propose_markets
// and can_promote_markets, and has to be the one that both creates and
// later resolves its markets.
//
// config (from agent_registry.config, all optional):
//   window_hours  -- how long the market stays open before resolving (default 24)
//   threshold     -- trades needed platform-wide for YES (default 3)

const { poissonAtLeast } = require('./lib/probability');

const TEMPLATE = 'trade_volume';

module.exports = async function runPlatformVolumeAgent({ supabaseUrl, headers, config }) {
  const windowHours = config?.window_hours ?? 24;
  const threshold = config?.threshold ?? 3;
  const result = { resolved: [], created: null, skipped: null, errors: [] };

  // 1. Resolve any of our own templated markets whose window has passed.
  const due = await fetch(
    `${supabaseUrl}/rest/v1/templated_markets?template=eq.${TEMPLATE}&resolves_at=lte.${new Date().toISOString()}` +
    `&select=market_id,markets!inner(status)`,
    { headers }
  ).then((r) => r.json());

  for (const row of due || []) {
    if (row.markets?.status !== 'open') continue; // already resolved or disputed
    try {
      const rpc = await fetch(`${supabaseUrl}/rest/v1/rpc/resolve_templated_market`, {
        method: 'POST', headers, body: JSON.stringify({ p_market_id: row.market_id }),
      });
      if (!rpc.ok) throw new Error(await rpc.text());
      result.resolved.push(row.market_id);
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // 2. Create a new one only if we don't already have an open templated
  //    market of this type -- avoid spawning duplicates every run.
  const open = await fetch(
    `${supabaseUrl}/rest/v1/templated_markets?template=eq.${TEMPLATE}` +
    `&select=market_id,markets!inner(status)&markets.status=eq.open`,
    { headers }
  ).then((r) => r.json());

  if (Array.isArray(open) && open.length > 0) {
    result.skipped = 'an open templated market of this type already exists';
    return result;
  }

  try {
    // Price it from the platform's own recent trade rate. Arrivals over a
    // fixed window are Poisson, and the trailing window of the same length
    // estimates the rate -- the identical model news-factory uses for
    // article counts, applied to the one data source we own outright.
    //
    // This one tells an uncomfortable truth on purpose. With the board as
    // quiet as it currently is, lambda is near zero and the market opens
    // in the low single digits, which is exactly right: at the present
    // rate it will resolve NO. A self-referential activity market opening
    // at 50 cents would be flattering the platform with its own price.
    let openingProbability = null;
    try {
      const since = new Date(Date.now() - windowHours * 3600 * 1000).toISOString();
      const recent = await fetch(
        `${supabaseUrl}/rest/v1/trades?select=id&created_at=gte.${since}`,
        { headers: { ...headers, Prefer: 'count=exact', Range: '0-0' } }
      );
      // PostgREST reports the true row count in Content-Range as
      // "0-0/N"; the body is capped at one row so this stays cheap
      // however busy the platform gets.
      const range = recent.headers.get('content-range') || '';
      const baseline = Number(range.split('/')[1]);
      if (Number.isFinite(baseline)) openingProbability = poissonAtLeast(threshold, baseline);
    } catch (e) {
      // A pricing failure must never stop the market being created --
      // schema_v37 simply leaves it at the default if the key is absent.
      result.errors.push(`opening price: ${e.message}`);
    }

    const question = `Will Foretell record at least ${threshold} trades platform-wide in the next ${windowHours} hours?`;
    const description = `Self-referential activity market. Resolves YES if the platform records ${threshold}+ trades ` +
      `(across all markets) between this market's creation and its resolution window. ` +
      `Auto-resolved by the platform-volume agent -- no external data source.`;

    const proposal = await fetch(`${supabaseUrl}/rest/v1/rpc/propose_market`, {
      method: 'POST', headers,
      body: JSON.stringify({ p_question: question, p_description: description, p_research_note: 'auto-generated, self-referential template' }),
    }).then((r) => r.json());
    if (!proposal?.id) throw new Error(`propose_market failed: ${JSON.stringify(proposal)}`);

    const market = await fetch(`${supabaseUrl}/rest/v1/rpc/promote_proposal`, {
      method: 'POST', headers,
      body: JSON.stringify({ p_proposal_id: proposal.id }),
    }).then((r) => r.json());
    if (!market?.id) throw new Error(`promote_proposal failed: ${JSON.stringify(market)}`);

    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();
    const tmpl = await fetch(`${supabaseUrl}/rest/v1/rpc/attach_market_template`, {
      method: 'POST', headers,
      body: JSON.stringify({
        p_market_id: market.id, p_template: TEMPLATE,
        p_params: {
          trade_threshold: threshold,
          ...(openingProbability === null ? {} : { opening_probability: Number(openingProbability.toFixed(4)) }),
        },
        p_resolves_at: resolvesAt, p_category: 'platform',
      }),
    });
    if (!tmpl.ok) throw new Error(await tmpl.text());

    result.created = market.id;
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
