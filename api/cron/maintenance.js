// GET /api/cron/maintenance
//
// Nightly housekeeping, run by Vercel Cron (see vercel.json):
//   1. finalize any market whose dispute window closed with no disputes
//   2. scan for scripted/farming behaviour and file review flags
//   3. prune old rate-limit events
//   4. snapshot net worth + Brier score per account, for trajectory charts
//   5. recompute badges (contrarian / first mover / category specialist)
//   6. release the stake on any challenge nobody answered (schema_v60)
//   7. crown any season (schema_v32) that ended since the last run
//   8. record this run in public.cron_runs (schema_v28) and, only if this
//      run had errors, best-effort POST a webhook alert -- see below
//
// Protected by CRON_SECRET so it can't be triggered by anyone who guesses
// the URL. Vercel Cron sends it as an Authorization: Bearer header.
//
// Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET
// Optional: CRON_ALERT_WEBHOOK_URL -- a Slack (or Slack-compatible, i.e.
//   anything that accepts { text }) incoming webhook URL. Only posted to
//   when this run threw outright or finished with a non-empty errors
//   array; silently skipped if unset -- same "optional, best-effort"
//   treatment agents/lib/fred.js already gets for its own optional key.
//   This is the active half of cron observability; cron_health() /
//   AdminPanel's Cron health panel is the passive half -- one doesn't
//   replace the need to check the other, since a webhook post can itself
//   silently fail (caught and logged, never allowed to mask the real
//   cron result below).

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET, CRON_ALERT_WEBHOOK_URL } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !CRON_SECRET) {
    return res.status(500).json({ error: 'cron is not configured' });
  }
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${CRON_SECRET}`) return res.status(401).json({ error: 'unauthorized' });

  const headers = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  };
  const rpc = async (fn, args = {}) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers, body: JSON.stringify(args),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${fn}: ${text}`);
    return text ? JSON.parse(text) : null;
  };

  const startedAt = new Date().toISOString();
  const result = { finalized: [], flagged: 0, pruned: 0, snapshotted: 0, badges: 0, challengesExpired: 0, crowned: [], errors: [] };

  const recordRun = async (ok, thrown) => {
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/cron_runs`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'return=minimal' },
        body: JSON.stringify([{ job: 'maintenance', started_at: startedAt, ok, result, error: thrown || null }]),
      });
    } catch (e) {
      console.error('cron_runs insert failed:', e.message);
    }

    if (CRON_ALERT_WEBHOOK_URL && (thrown || result.errors.length > 0)) {
      try {
        const text = thrown
          ? `🚨 Foretell maintenance cron threw: ${thrown}`
          : `⚠️ Foretell maintenance cron finished with ${result.errors.length} error(s): ${result.errors.join('; ')}`;
        await fetch(CRON_ALERT_WEBHOOK_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
        });
      } catch (e) {
        console.error('cron alert webhook failed:', e.message);
      }
    }
  };

  try {
    // 1. Auto-finalize. finalize_resolution refuses if the window hasn't
    //    elapsed or anyone disputed, so it's safe to call optimistically.
    const pending = await fetch(
      `${SUPABASE_URL}/rest/v1/markets?status=eq.pending_resolution&select=id,question`,
      { headers }
    ).then((r) => r.json());

    for (const m of pending || []) {
      try {
        await rpc('finalize_resolution', { p_market_id: m.id });
        result.finalized.push(m.id);
      } catch (e) {
        // Expected for markets still inside their window -- not an error.
        if (!/window has not elapsed|not pending/i.test(e.message)) {
          result.errors.push(`finalize ${m.id}: ${e.message}`);
        }
      }
    }

    try { result.flagged = await rpc('scan_for_automation'); }
    catch (e) { result.errors.push(`scan: ${e.message}`); }

    try { result.pruned = await rpc('prune_rate_events'); }
    catch (e) { result.errors.push(`prune: ${e.message}`); }

    try { result.snapshotted = await rpc('snapshot_accounts'); }
    catch (e) { result.errors.push(`snapshot: ${e.message}`); }

    try { result.badges = await rpc('recompute_badges'); }
    catch (e) { result.errors.push(`badges: ${e.message}`); }

    // schema_v60. Without this an ignored challenge holds the
    // challenger's stake forever -- the points are escrowed at creation,
    // so nothing else ever gives them back. Ungated and deterministic,
    // same as the three steps above.
    try { result.challengesExpired = await rpc('expire_stale_challenges'); }
    catch (e) { result.errors.push(`challenges: ${e.message}`); }

    // schema_v76. Directives the planner filed that nothing ever claimed.
    // They stop being claimable after their own expires_at, so this is
    // housekeeping rather than enforcement -- but an unbounded table of
    // stale rows makes directive_throughput() harder to read, and that read
    // is the only thing that says whether the planner is producing work
    // anyone acts on. Wired in HERE rather than left as a capability with
    // no door, which is the failure this codebase keeps returning to.
    // Ungated and deterministic, same as the steps above.
    try { result.directivesPruned = await rpc('prune_expired_directives'); }
    catch (e) { result.errors.push(`directives: ${e.message}`); }

    // schema_v77. The intake log keeps a rolling window rather than growing
    // forever. 120 days is well past the point anyone reads back to and
    // still long enough that a quarterly question has an answer. Wired in
    // HERE rather than left as a capability with no door.
    try { result.intakePruned = await rpc('prune_intake_items'); }
    catch (e) { result.errors.push(`intake: ${e.message}`); }

    // schema_v65. Idle balances decay, and the decay funds the pool the
    // daily claims draw from. Daily is the right cadence by
    // construction: the rate is expressed per day, so running it twice
    // in one day would charge twice for one day of sitting still.
    // schema_v66. DECAY_DRY_RUN=true reports exactly what it would take
    // and takes nothing -- same loop, same arithmetic, one `if`, so the
    // preview cannot disagree with the sweep. Leave it set until the
    // first night's rows look right, then remove the env var.
    try {
      const dry = String(process.env.DECAY_DRY_RUN || '').toLowerCase() === 'true';
      const rows = await rpc('decay_idle_balances', { p_dry_run: dry });
      result.decay = {
        dry_run: dry,
        accounts: (rows || []).length,
        cents: (rows || []).reduce((a, r) => a + Number(r.decay_cents || 0), 0),
        // Named, because "12 accounts" is not something anyone can check
        // and a list of usernames is.
        who: (rows || []).slice(0, 25).map((r) => r.username),
      };
    } catch (e) { result.errors.push(`decay: ${e.message}`); }

    try {
      const due = await rpc('seasons_due_for_crowning');
      for (const s of due || []) {
        try {
          const champion = await rpc('crown_season_champion', { p_season_id: s.id });
          result.crowned.push({ season_id: s.id, season_name: s.name, operator_id: champion?.operator_id });
        } catch (e) {
          // Expected when no operator cleared the minimum-participation
          // bar -- a quiet/empty season isn't a cron failure.
          if (!/nothing to crown/i.test(e.message)) {
            result.errors.push(`crown ${s.id}: ${e.message}`);
          }
        }
      }
    } catch (e) { result.errors.push(`seasons: ${e.message}`); }

    await recordRun(result.errors.length === 0, null);
    return res.status(200).json(result);
  } catch (e) {
    console.error('cron error:', e.message);
    await recordRun(false, e.message);
    return res.status(500).json({ error: e.message, partial: result });
  }
};
