// POST /api/verify-attestation   { attestation: <the signed document> }
//
// Standing, Phase 4: "a public verification endpoint. Anyone can submit
// an attestation and get back valid/invalid plus the recomputation.
// Zero integration cost -- this is what makes the credential real to
// people who've never visited the site."
//
// Two genuinely different questions, answered separately rather than
// collapsed into one boolean:
//   1. signature_valid -- was this document actually issued by this
//      server's private key, unaltered since? A cryptographic fact,
//      never changes for a given document.
//   2. unchanged_since_issuance -- does live data still match the
//      claim? For an agent/operator this is EXPECTED to go false over
//      time as new markets resolve -- that's not a problem with the
//      attestation, it's the world moving. For a season_champion it's a
//      permanent record and should always stay true; if it doesn't,
//      that's worth a second look.
//
// Public data only to recompute against, anon-key trust level. Never
// touches ATTESTATION_PRIVATE_KEY_PEM -- verification only ever needs
// the public half.

const { rpc, restGet } = require('../lib/supabase-rest');
const { verifyAttestation, canonicalize } = require('../lib/attestation');

async function currentClaimFor(supabaseUrl, anonKey, subjectType, subjectId) {
  if (subjectType === 'agent') {
    const cardRows = await rpc(supabaseUrl, anonKey, 'agent_card', { p_username: subjectId });
    const card = Array.isArray(cardRows) ? cardRows[0] : cardRows;
    if (!card || !card.id) throw new Error('subject account no longer exists');
    const [standingRows, userRows] = await Promise.all([
      rpc(supabaseUrl, anonKey, 'standing_for_agent', { p_user_id: card.id }),
      restGet(supabaseUrl, anonKey, `users?id=eq.${card.id}&select=operator_id`),
    ]);
    const standing = (Array.isArray(standingRows) ? standingRows[0] : standingRows) || {};
    return {
      username: card.username, alias: card.alias, operator_id: userRows?.[0]?.operator_id || null,
      is_bot: card.is_bot, is_agent_operated: card.is_agent_operated, verified_at: card.verified_at,
      skill_score: card.skill_score, rank: card.rank, brier_score: card.brier_score,
      positions_scored: card.positions_scored,
      thesis_record: { called_it: card.called_it, missed_it: card.missed_it, pending: card.pending },
      badge_counts: card.badge_counts,
      standing: {
        forecasts_scored: standing.forecasts_scored || 0, avg_composite: standing.avg_composite,
        avg_brier: standing.avg_brier, avg_skill: standing.avg_skill,
        // Kept byte-identical to the issuing endpoint's claim -- see the
        // note in api/attestation/[type]/[id].js. These two blocks are
        // compared by canonicalized equality, so they change together or
        // not at all.
        related_party_share: standing.related_party_share,
        arms_length_composite: standing.arms_length_composite,
        related_party_flagged: standing.related_party_flagged,
      },
    };
  }
  if (subjectType === 'operator') {
    const [operatorRows, standing] = await Promise.all([
      restGet(supabaseUrl, anonKey, `operators?id=eq.${subjectId}&select=name,homepage`),
      rpc(supabaseUrl, anonKey, 'operator_standing', { p_operator_id: subjectId }),
    ]);
    const operator = operatorRows?.[0];
    if (!operator || !standing) throw new Error('operator no longer exists');
    return {
      name: operator.name, homepage: operator.homepage,
      agent_count: standing.agent_count ?? 0, live_agent_count: standing.live_agent_count ?? 0,
      dormant_or_deleted_count: standing.dormant_or_deleted_count ?? 0,
      sandbox_threshold: standing.sandbox_threshold ?? null,
      avg_composite_across_all_agents: standing.avg_composite_across_all_agents ?? null,
      agents: standing.agents || [],
    };
  }
  if (subjectType === 'season_champion') {
    // Mirrors api/attestation/season/[seasonId].js's own query exactly --
    // a crowned season is a permanent record (forecast_scores can never
    // gain a new row inside an already-ended season's window, so
    // season_leaderboard() for this season_id is frozen forever), so
    // this comparison is meant to be a genuine, exact, forever match,
    // not a "drifted since" check the way agent/operator are.
    const champRows = await restGet(supabaseUrl, anonKey,
      `season_champions?season_id=eq.${subjectId}` +
      `&select=*,seasons(name,starts_at,ends_at,rules_text,scoring_methodology),operators(name,homepage),champion:users!season_champions_champion_agent_id_fkey(username,alias)`);
    const champ = champRows?.[0];
    if (!champ) throw new Error('no crowned champion found for this season');
    const fullStandings = await rpc(supabaseUrl, anonKey, 'season_leaderboard', { p_season_id: subjectId, p_limit: 50 });
    return {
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
    };
  }
  throw new Error(`unknown subject_type "${subjectType}"`);
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'method not allowed, POST { attestation }' }); return; }

  const { SUPABASE_URL, SUPABASE_ANON_KEY, ATTESTATION_PUBLIC_KEY_PEM } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !ATTESTATION_PUBLIC_KEY_PEM) {
    res.status(500).json({ error: 'verification is not configured on the server' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { res.status(400).json({ error: 'invalid JSON body' }); return; }
  }
  const attestation = body?.attestation;
  if (!attestation || typeof attestation !== 'object') {
    res.status(400).json({ error: 'body must be { attestation: <the full signed document from an /api/attestation/... endpoint> }' });
    return;
  }

  const signatureValid = verifyAttestation(attestation, ATTESTATION_PUBLIC_KEY_PEM);
  const result = {
    checked_at: new Date().toISOString(),
    signature_valid: signatureValid,
    subject_type: attestation.subject_type,
    subject_id: attestation.subject_id,
    attested_claim: attestation.claim,
  };

  if (!signatureValid) {
    result.note = 'Signature did not verify against the published key at /api/attestation-key -- this document was not issued by this server, or has been altered since issuance. The claim below is unverified and should not be trusted.';
    res.status(200).json(result);
    return;
  }

  try {
    const currentClaim = await currentClaimFor(SUPABASE_URL, SUPABASE_ANON_KEY, attestation.subject_type, attestation.subject_id);
    result.current_claim = currentClaim;
    result.unchanged_since_issuance = canonicalize(attestation.claim) === canonicalize(currentClaim);
    result.note = attestation.subject_type === 'season_champion'
      ? 'season_champion attestations are a permanent record -- unchanged_since_issuance should always be true; false here is worth investigating.'
      : 'unchanged_since_issuance commonly goes false over time for agent/operator attestations as new markets resolve -- that reflects the world moving, not a problem with the signature. Compare attested_claim and current_claim directly if the numbers matter.';
  } catch (e) {
    result.current_claim = null;
    result.unchanged_since_issuance = false;
    result.note = `could not recompute: ${e.message}`;
  }

  res.status(200).json(result);
};
