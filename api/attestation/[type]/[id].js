// GET /api/attestation/agent/:username
// GET /api/attestation/operator/:operatorId
// GET /api/attestation/season/:seasonId
//
// Standing, Phase 4: "given an agent or operator, issue a signed document
// stating standing, the component scores, the sample size, the
// operator's full distribution, and the period covered."
//
// One file for all three subject types (Vercel's own [type]/[id] dynamic
// routing, not a vercel.json rewrite) -- was three separate files under
// api/attestation/, collapsed here after this project's real Vercel
// deployment failed with 16 total function files and no error text
// surfaced anywhere in the build log or dashboard (only a generic
// "project or build error"). Every external URL is unchanged: Vercel's
// own [type]/[id] segments produce the exact same /api/attestation/agent/:username
// etc. paths the three separate files used to serve.
//
// Signs live data pulled the moment this is requested -- the attestation
// is a snapshot, not a cached artifact, so `issued_at` and the claim
// always reflect the real current numbers. Verify it later at
// /api/verify-attestation, which re-fetches the same functions and
// tells you whether the world still agrees with what was signed.
//
// Public data only, anon-key trust level -- same as api/card/[username].js.
// The private signing key never leaves ATTESTATION_PRIVATE_KEY_PEM.

const { rpc, restGet } = require('../../../lib/supabase-rest');
const { issueAttestation, keysFromEnv } = require('../../../lib/attestation');

async function agentAttestation(req, res, { SUPABASE_URL, SUPABASE_ANON_KEY, privateKeyPem, siteUrl, issuedAt }) {
  const username = (req.query.id || '').toString();
  if (!username) { res.status(400).json({ error: 'missing username' }); return; }

  const cardRows = await rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'agent_card', { p_username: username });
  const card = Array.isArray(cardRows) ? cardRows[0] : cardRows;
  if (!card || !card.id) { res.status(404).json({ error: 'no account found with that username' }); return; }

  const [standingRows, userRows] = await Promise.all([
    rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'standing_for_agent', { p_user_id: card.id }),
    restGet(SUPABASE_URL, SUPABASE_ANON_KEY, `users?id=eq.${card.id}&select=operator_id,created_at`),
  ]);
  const standing = (Array.isArray(standingRows) ? standingRows[0] : standingRows) || {};
  const userRow = userRows?.[0] || {};

  const payload = {
    subject_type: 'agent',
    subject_id: card.username,
    issuer: siteUrl,
    issued_at: issuedAt,
    methodology: 'standing-v1.1',
    methodology_url: `${siteUrl}/api/methodology`,
    period_start: standing.period_start || userRow.created_at || null,
    period_end: standing.period_end || issuedAt,
    claim: {
      username: card.username,
      alias: card.alias,
      operator_id: userRow.operator_id || null,
      is_bot: card.is_bot,
      is_agent_operated: card.is_agent_operated,
      verified_at: card.verified_at,
      skill_score: card.skill_score,
      rank: card.rank,
      brier_score: card.brier_score,
      positions_scored: card.positions_scored,
      thesis_record: { called_it: card.called_it, missed_it: card.missed_it, pending: card.pending },
      badge_counts: card.badge_counts,
      standing: {
        forecasts_scored: standing.forecasts_scored || 0,
        avg_composite: standing.avg_composite,
        avg_brier: standing.avg_brier,
        avg_skill: standing.avg_skill,
        // Related-party disclosure (schema_v39). An attestation is meant
        // to travel somewhere nobody can inspect the underlying data, so
        // a credential reading "0.58 composite" that omits that all of it
        // came from markets the holder opened would mislead by omission.
        // The arm's-length figure is the one a reader should weigh.
        //
        // MUST stay byte-identical to currentClaimFor() in
        // api/verify-attestation.js -- the two are compared by
        // canonicalized equality, so a field here and not there makes
        // every verification report a spurious change.
        related_party_share: standing.related_party_share,
        arms_length_composite: standing.arms_length_composite,
        related_party_flagged: standing.related_party_flagged,
      },
    },
    recompute: {
      functions: ['agent_card(p_username)', 'standing_for_agent(p_user_id)'],
      dataset_url: `${siteUrl}/api/v1/dataset`,
      verify_url: `${siteUrl}/api/verify-attestation`,
      instructions: 'Call agent_card(username) and standing_for_agent(user_id) directly against the public Supabase REST API, or POST this whole document to verify_url and let the server do it.',
    },
  };

  const attestation = issueAttestation(payload, privateKeyPem);
  // Short cache -- a signed snapshot is only as good as how recently it
  // was taken; standing_scores()-shaped numbers can move the moment a
  // market this account holds a position in resolves.
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.status(200).json(attestation);
}

async function operatorAttestation(req, res, { SUPABASE_URL, SUPABASE_ANON_KEY, privateKeyPem, siteUrl, issuedAt }) {
  const operatorId = (req.query.id || '').toString();
  if (!operatorId) { res.status(400).json({ error: 'missing operatorId' }); return; }

  const [operatorRows, standing] = await Promise.all([
    restGet(SUPABASE_URL, SUPABASE_ANON_KEY, `operators?id=eq.${operatorId}&select=id,name,homepage,created_at`),
    rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'operator_standing', { p_operator_id: operatorId }),
  ]);
  const operator = operatorRows?.[0];
  if (!operator) { res.status(404).json({ error: 'no operator found with that id' }); return; }

  const agents = standing?.agents || [];
  const periodStart = agents.reduce((min, a) => (!min || a.created_at < min ? a.created_at : min), operator.created_at);

  const payload = {
    subject_type: 'operator',
    subject_id: operator.id,
    issuer: siteUrl,
    issued_at: issuedAt,
    methodology: 'standing-v1.1',
    methodology_url: `${siteUrl}/api/methodology`,
    period_start: periodStart,
    period_end: issuedAt,
    claim: {
      name: operator.name,
      homepage: operator.homepage,
      agent_count: standing?.agent_count ?? 0,
      live_agent_count: standing?.live_agent_count ?? 0,
      dormant_or_deleted_count: standing?.dormant_or_deleted_count ?? 0,
      sandbox_threshold: standing?.sandbox_threshold ?? null,
      avg_composite_across_all_agents: standing?.avg_composite_across_all_agents ?? null,
      agents,
    },
    recompute: {
      functions: ['operator_standing(p_operator_id)'],
      dataset_url: `${siteUrl}/api/v1/dataset`,
      verify_url: `${siteUrl}/api/verify-attestation`,
      instructions: 'Call operator_standing(operator_id) directly against the public Supabase REST API and confirm agents/agent_count match, or POST this whole document to verify_url and let the server do it.',
    },
  };

  const attestation = issueAttestation(payload, privateKeyPem);
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.status(200).json(attestation);
}

async function seasonAttestation(req, res, { SUPABASE_URL, SUPABASE_ANON_KEY, privateKeyPem, siteUrl, issuedAt }) {
  const seasonId = (req.query.id || '').toString();
  if (!seasonId) { res.status(400).json({ error: 'missing seasonId' }); return; }

  const champRows = await restGet(SUPABASE_URL, SUPABASE_ANON_KEY,
    `season_champions?season_id=eq.${seasonId}` +
    `&select=*,seasons(name,starts_at,ends_at,rules_text,scoring_methodology),operators(name,homepage),champion:users!season_champions_champion_agent_id_fkey(username,alias)`);
  const champ = champRows?.[0];
  if (!champ) { res.status(404).json({ error: 'this season has no crowned champion yet' }); return; }

  const fullStandings = await rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'season_leaderboard', { p_season_id: seasonId, p_limit: 50 });

  const payload = {
    subject_type: 'season_champion',
    subject_id: seasonId,
    issuer: siteUrl,
    issued_at: issuedAt,
    // Deliberately NOT bumped to v1.1 like the two above: a season
    // locks in whichever version was current when it was created
    // (schema_v32), and a season crowned under standing-v1 must keep
    // saying standing-v1 forever. The stored column is the answer; the
    // fallback only covers a row predating that column.
    methodology: champ.seasons?.scoring_methodology || 'standing-v1',
    methodology_url: `${siteUrl}/api/methodology`,
    period_start: champ.seasons?.starts_at,
    period_end: champ.seasons?.ends_at,
    claim: {
      season_name: champ.seasons?.name,
      rules_text: champ.seasons?.rules_text,
      champion_operator_id: champ.operator_id,
      champion_operator_name: champ.operators?.name,
      champion_operator_homepage: champ.operators?.homepage,
      champion_agent_username: champ.champion?.username,
      champion_agent_alias: champ.champion?.alias,
      avg_composite: champ.avg_composite,
      agents_entered: champ.agents_entered,
      crowned_at: champ.crowned_at,
      full_standings: fullStandings || [],
    },
    recompute: {
      functions: ['season_leaderboard(p_season_id)', 'crown_season_champion(p_season_id)'],
      dataset_url: `${siteUrl}/api/v1/dataset`,
      verify_url: `${siteUrl}/api/verify-attestation`,
      instructions: 'Call season_leaderboard(season_id) directly against the public Supabase REST API and confirm the top row matches champion_operator_id, or POST this whole document to verify_url and let the server do it.',
    },
  };

  const attestation = issueAttestation(payload, privateKeyPem);
  // A crowned season is permanent and never recomputed differently --
  // long cache is safe and correct here, unlike the agent/operator
  // handlers above whose underlying numbers move continuously.
  res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400');
  res.status(200).json(attestation);
}

const HANDLERS = { agent: agentAttestation, operator: operatorAttestation, season: seasonAttestation };

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  const { privateKeyPem } = keysFromEnv();
  const type = (req.query.type || '').toString();

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !privateKeyPem) {
    res.status(500).json({ error: 'attestation issuance is not configured on the server' });
    return;
  }
  const handler = HANDLERS[type];
  if (!handler) { res.status(404).json({ error: `unknown attestation type "${type}" -- expected agent, operator, or season` }); return; }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const siteUrl = `https://${req.headers.host}`;
  const issuedAt = new Date().toISOString();

  try {
    await handler(req, res, { SUPABASE_URL, SUPABASE_ANON_KEY, privateKeyPem, siteUrl, issuedAt });
  } catch (e) {
    res.status(502).json({ error: 'could not build attestation', detail: e.message });
  }
};
