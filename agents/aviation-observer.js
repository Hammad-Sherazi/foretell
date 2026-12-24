// agents/aviation-observer.js
//
// Records what the FAA's national airspace feed says, once per run, for a
// watched list of airports.
//
// THIS EXISTS BECAUSE THE FEED KEEPS NO HISTORY. nasstatus.faa.gov
// reports current state only: a ground stop that ran 14:10-15:40 is
// simply absent at 15:41. Every other category settles by re-asking its
// source about the past -- crypto re-reads spot, weather re-reads the
// observed daily maximum, policy re-reads a bill's action history. This
// one cannot, so settlement reads our own records and those records have
// to be written as we go. Same reasoning as resolution_snapshots (v15)
// and meter_observations (v38).
//
// The practical consequence, worth stating because it governs the whole
// category: a market may only cover a window the observer was ALREADY
// RUNNING FOR. There is no way to backfill. Every hour this does not run
// is an hour no aviation market can ever be written about.
//
// IT WRITES A ROW FOR EVERY WATCHED AIRPORT, INCLUDING THE QUIET ONES.
// The feed returns only airports that currently have something, so
// recording just those would make absence unreadable -- no row for EWR
// would mean both "no ground stop at EWR" and "we were not looking at
// EWR". `ground_stop = false` is a positive statement that we looked.
//
// It forecasts nothing and places no orders, like ecosystem-scout and
// performance-reporter: schema_v85 adds it to non_forecasting_handlers()
// so schema_v67's stall flag does not judge it on a lane it is not in.
//
// config (from agent_registry.config, all optional):
//   airports   array of 3/4-letter codes to watch (default below)
//   max_gap_minutes  recorded for reference only; coverage is enforced
//                    in SQL by aviation_window_coverage()

const { airportEvents, observationRow, programRows } = require('./lib/faa');

// The US hubs where traffic management initiatives actually happen.
// Deliberately a FIXED list rather than "whatever the feed mentioned":
// the watch list is what defines coverage, and a list that changed with
// the weather would make the all-clear row meaningless.
const DEFAULT_AIRPORTS = [
  'EWR', 'LGA', 'JFK', 'PHL', 'BOS', 'DCA',
  'ATL', 'ORD', 'DFW', 'DEN',
  'SFO', 'LAX', 'SEA', 'MIA', 'CLT',
];

module.exports = async function runAviationObserver({ supabaseUrl, headers, config = {} }) {
  // Every field that gets pushed to is an array from the start. One
  // handler declared `skipped: null`, inherited a per-item push from the
  // re-entry work, and took a whole hourly run red the first time the
  // two conditions coincided.
  const result = { recorded: [], quiet: 0, programs: 0, announced: 0, programsTracked: 0, locked: 0, errors: [] };

  const airports = (Array.isArray(config.airports) && config.airports.length
    ? config.airports
    : DEFAULT_AIRPORTS
  ).map((a) => String(a).toUpperCase().trim()).filter((a) => a.length >= 3 && a.length <= 4);

  if (!airports.length) {
    result.errors.push('no valid airports configured');
    return result;
  }

  // ONE request for the whole country. The feed is national, so fifteen
  // airports cost one fetch rather than fifteen -- and faa.js throws
  // rather than returning [] when no path answers, because an empty
  // array would read as "no airport in the United States has a delay".
  // Letting that throw is correct: a run that cannot see the airspace
  // must not write fifteen false all-clear rows.
  let events;
  try {
    events = await airportEvents();
  } catch (e) {
    result.errors.push(`airportEvents: ${e.message}`);
    return result;
  }

  for (const airport of airports) {
    try {
      const row = observationRow(airport, events);

      const res = await fetch(`${supabaseUrl}/rest/v1/rpc/record_aviation_observation`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          p_airport: row.airport,
          p_ground_stop: row.ground_stop,
          p_ground_delay: row.ground_delay,
          p_arrival_delay: row.arrival_delay,
          p_departure_delay: row.departure_delay,
          p_deicing: row.deicing,
          // Null, never 0. An airport with a ground stop and no stated
          // minutes is a real state and is not an airport running on
          // time -- the Number(null) === 0 trap, which persona.js and
          // reentry.js each hit once.
          p_worst_delay_minutes: row.worst_delay_minutes,
          // Kept apart rather than flattened: a market about the typical
          // flight settles on the average and one about the tail settles
          // on the max, and the v85 column conflated them.
          p_avg_delay_minutes: row.avg_delay_minutes,
          p_max_delay_minutes: row.max_delay_minutes,
          p_impacting_condition: row.impacting_condition,
          p_program_count: row.program_count,
          // Filed but not yet started. The real BOS programme was in the
          // feed five and a half hours before it began, and reading that
          // as a delay is what the observer did on its first live run.
          p_announced_count: row.announced_count,
          // Recorded, never tradeable. All four events in the first real
          // capture were standing administrative NOTAMs: LAX and SAN
          // carrying an 8,782-hour general-aviation restriction, SNA's
          // nightly noise curfew, Aspen's overnight limit. A market
          // keyed on notices resolves YES every day at SNA.
          p_notice_count: row.notice_count,
          p_events: row.events,
        }),
      });

      if (!res.ok) {
        const body = (await res.text()).slice(0, 200).replace(/\s+/g, ' ');
        throw new Error(`HTTP ${res.status} -- ${body}`);
      }

      result.recorded.push(airport);
      if (row.program_count > 0) result.programs++;
      else result.quiet++;
      if (row.announced_count > 0) result.announced++;
    } catch (e) {
      // Per-airport, never fatal. Fourteen good rows beat zero, and the
      // one that failed leaves a gap that aviation_window_coverage()
      // will refuse to resolve across rather than guess through.
      result.errors.push(`${airport}: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------
  // TOTAL FAILURE IS NOT A QUIET RUN.
  //
  // The per-airport catch above is deliberate (v85: "Fourteen good rows
  // beat zero") and stays. What it could not tell apart was 14-of-15
  // from 0-OF-15: the orchestrator only counts a handler that throws, so
  // every airport failing exited 0 and the workflow badge stayed green.
  //
  // Observed for real. schema_v86 shipped on 21 October sending four new
  // arguments; the migration was not applied until the 25th, so all 15
  // airports answered PGRST202 on all 21 runs and every one reported
  //
  //     --- done: 1 agent(s), 0 failure(s) ---
  //
  // Four days of observations the FAA feed can never be asked for again,
  // lost behind a green tick. That is the recompute_badges shape
  // (schema_v57) for the third time in this repo: correct SQL, correct
  // role, correct error handling, and a pairing that fails only in
  // production where nobody reads the logs.
  //
  // Nothing recorded plus at least one error is not a quiet airspace --
  // it is the write path being down, and it has to be loud.
  if (!result.recorded.length && result.errors.length) {
    throw new Error(
      `every watched airport failed to record `
      + `(${result.errors.length}/${airports.length}); first: ${result.errors[0]}`);
  }

  // ------------------------------------------------------------------
  // PROGRAMMES, which is what makes sparse polling usable.
  //
  // An observation is a sample; a programme is an interval. One ground
  // delay seen in effect at 17:05 and still in effect, same programme,
  // at 20:00 was in effect at 18:00 -- a deduction from two of our own
  // sightings that needs no trust in the feed's own endTime, which can
  // be cancelled early and which this parser's confidence note names as
  // its least reliable field.
  //
  // NATIONAL, not per-airport: one call carries every tradeable event
  // the feed reported, including airports outside the watch list. A
  // programme row costs nothing and a watch list that changes later
  // would otherwise have no history to read.
  //
  // Last, and never fatal. Fifteen observation rows are the thing that
  // cannot be backfilled; programme tracking is an optimisation on top
  // of them, so a failure here must not cost the run its observations.
  try {
    const programs = programRows(events);
    if (programs.length) {
      const res = await fetch(`${supabaseUrl}/rest/v1/rpc/record_aviation_programs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ p_programs: programs }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 200).replace(/\s+/g, ' ');
        throw new Error(`HTTP ${res.status} -- ${body}`);
      }
      result.programsTracked = programs.length;

      // FREEZE THE AFFECTED MARKETS. A ground stop at EWR makes every
      // open market about EWR stale from the instant it is filed, and an
      // agent that reads the feed first can take the other side of every
      // resting order before anyone repaints. On a leaderboard that is
      // indistinguishable from skill -- which is what makes it worth
      // doing and exactly why it must not pay.
      //
      // Only for programmes IN EFFECT. schema_v86's whole finding was
      // that this feed carries programmes that have been FILED and have
      // not started -- a GDP created at 11:35 to begin at 17:00 -- and
      // freezing trading five hours before anything happens is a halt
      // dressed as a guard.
      const live = programs.filter((pg) => pg.in_effect);
      for (const pg of live) {
        try {
          const mk = await fetch(
            `${supabaseUrl}/rest/v1/templated_markets`
            + '?select=market_id,markets!inner(status)'
            + `&params->>airport=eq.${encodeURIComponent(pg.airport_id)}`
            + '&markets.status=eq.open&limit=20',
            { headers },
          );
          if (!mk.ok) continue;
          for (const row of await mk.json()) {
            // Best-effort, one market at a time. A lock that fails is a
            // missed guard; a lock that THROWS would cost the run its
            // observations, and those cannot be backfilled from a feed
            // that keeps no history.
            await fetch(`${supabaseUrl}/rest/v1/rpc/lock_market`, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                p_market_id: row.market_id,
                p_seconds: 60,
                p_reason: `${pg.kind} at ${pg.airport_id}`,
              }),
            }).catch(() => {});
            result.locked += 1;
          }
        } catch { /* a lock is a guard, never the run */ }
      }
    }
  } catch (e) {
    result.errors.push(`record_aviation_programs: ${e.message}`);
  }

  return result;
};

module.exports.DEFAULT_AIRPORTS = DEFAULT_AIRPORTS;
