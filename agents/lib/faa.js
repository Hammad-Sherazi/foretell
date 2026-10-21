// agents/lib/faa.js
//
// FAA National Airspace System status. Free, no API key, no
// registration -- and unlike every other source in this directory, no
// licence question either: US Government works are public domain
// (17 U.S.C. section 105), so the responses can be stored, republished,
// exported through api/dataset.js and signed into an attestation.
//
// That last point is why this source was chosen over OpenSky, which is
// cheaper in every other respect. OpenSky's terms exclude "any
// operational REST API use" from the free licence and forbid
// redistribution -- and a platform whose entire product is a PUBLISHED,
// signed, redistributable claim cannot be built on data it agreed not to
// distribute. The problem there is not cost, it is that the attestation
// would be a claim we had no right to make.
//
// ---------------------------------------------------------------------
// API-CONFIDENCE NOTE, per the checklist in AGENTS.md's bridge section
//
// **Updated 2026-09-30: a real response has now been captured**, from a
// machine with egress, and it is in scripts/fixtures/faa/. What that
// changes, stated per piece rather than as one confidence level:
//
//   CERTAIN    the live endpoint, the outer shape (one row per airport),
//              and the event kinds -- they are the response's own key
//              names, so there is nothing left to guess.
//   OBSERVED   the inner shape of an `airportClosure` and a `freeForm`:
//              ten keys, identical across both.
//   STILL A    the inner shape of the TMI lane -- groundStop,
//   GUESS      groundDelay, arrivalDelay, departureDelay, deicing. Every
//              one was null in the capture, and they are the only kinds
//              a market may be built on (see LANES below). The delay
//              field names in ALIASES remain documentation-derived.
//
// So the next thing this file needs is a capture taken during real
// disruption -- a US weather afternoon. Until then a delay-MINUTES
// market cannot honestly be minted; a ground-stop PRESENCE market can.
//
// That is the same confidence level agents/lib/openmeteo.js shipped at.
// Its endpoint held and its parser held; agents/lib/moltbook.js, built
// the same way, was right about the endpoint and WRONG about the
// response shape. So the parsing here is deliberately shape-tolerant
// (see pickEvents and the ALIASES tables), every failure throws with the
// URL in the message rather than returning an empty result a caller
// would read as "nothing happening at any airport today", and the
// testable half is separated from the HTTP so scripts/test-faa.js can
// exercise it with no network at all.
//
// Run `node scripts/capture-faa-fixtures.js` from a machine with egress
// before trusting any of it. That script saves real responses into
// scripts/fixtures/faa/ and the test suite reads them.
//
// ---------------------------------------------------------------------
// THE ARCHITECTURAL FACT THAT SHAPES EVERYTHING DOWNSTREAM
//
// **This feed reports CURRENT STATE and keeps no history.** A ground
// stop that ran 14:10-15:40 is simply absent by 15:41.
//
// So "was there a ground stop at EWR today" CANNOT be answered by one
// query at resolution time, which is how every other category here
// settles: crypto re-reads the spot price, weather re-reads the observed
// maximum, policy re-reads the bill's action history. All of those
// sources answer about the past. This one does not.
//
// Aviation therefore needs an hourly OBSERVER that records what it saw,
// and settlement reads our own recorded observations rather than
// re-querying the FAA. That is the same reasoning schema_v15 gives for
// resolution_snapshots -- positions do not survive settlement, so the
// snapshot IS the permanent record -- and schema_v38 gives for
// meter_observations freezing the projection before re-anchoring.
//
// The consequence for market design is a real constraint, not a detail:
// a market may only be opened once the observer has been running, and
// its window must lie entirely inside the observed period. Opening a
// market about this morning when polling started at noon produces a
// question nothing can settle, which is exactly what
// meters.market_cadence_hours exists to prevent.

const NAS_BASE = 'https://nasstatus.faa.gov';

// Established by the first real capture rather than guessed:
//
//   /api/airport-events                 200, JSON        <- the one
//   /api/airport-status-information     200, but **XML** (the legacy
//                                       fly.faa.gov/AirportStatus.dtd
//                                       feed) -- a second view of the
//                                       same data, grouped by
//                                       <Delay_type><Name>, worth
//                                       keeping in mind as a cross-check
//                                       but not parseable by this module
//   /api/status                         404
//   soa.smext.faa.gov/asws/...          ENOTFOUND -- that service is gone
//
// `nasstatus-alpha.faa.gov/api/airport-events` is NOT a byte-identical
// mirror, which the first capture wrongly concluded. On 2026-09-30 the
// two matched once the per-request `id` uuids were masked -- but that
// was one quiet moment with four standing NOTAMs and nothing moving. On
// 2026-10-21, during a real ground delay programme, production returned
// FIVE airports (ASE BOS ELM LAX SAN) and alpha returned FOUR. They
// disagree about live state, so "identical" described a coincidence of
// a still airspace rather than a property of the two hosts.
//
// It stays off EVENT_PATHS regardless, and now for a better reason:
// production is the authoritative feed, alpha is a staging host whose
// contents we have just watched diverge, and falling back to it during
// an outage would settle markets against a dataset we cannot vouch for.
// Both are captured as fixtures so the divergence stays checkable.
const EVENT_PATHS = ['/api/airport-events'];

const MIN_GAP_MS = 2000;   // courtesy: no published limit is not a licence
const TIMEOUT_MS = 20000;

// Same shape gdelt.js settled on after the ecosystem scout lost nine of
// eleven entities to transient failures, and the shape openmeteo.js had
// to be retrofitted with after taking gdelt's throttle and not its
// retry. Three attempts, jittered, and the throttle applies to every
// attempt because a retry is a request too.
const TIMING = {
  attempts: 3,
  baseDelayMs: 2000,
  maxDelayMs: 10000,
  jitterMs: 500,
};

// 4xx that mean "ask again later" rather than "you asked wrongly". A 404
// here is load-bearing rather than retryable: it is how EVENT_PATHS
// falls through to the next candidate.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

let lastRequestAt = 0;
let chain = Promise.resolve();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function backoffFor(attempt) {
  const exp = Math.min(TIMING.maxDelayMs, TIMING.baseDelayMs * Math.pow(2, attempt - 1));
  return exp + Math.floor(Math.random() * TIMING.jitterMs);
}

// `fetch failed` names nothing on its own; undici puts the real reason
// on `cause`. openmeteo.js learned this from a production line that read
// exactly "fetch failed" and identified nothing.
function describe(e) {
  const base = e?.message || String(e);
  const cause = e?.cause?.code || e?.cause?.message;
  return cause ? `${base} (${cause})` : base;
}

async function request(url) {
  const run = chain.then(async () => {
    let lastErr = null;

    for (let attempt = 1; attempt <= TIMING.attempts; attempt++) {
      const wait = MIN_GAP_MS - (Date.now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();

      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { accept: 'application/json' },
        });
        const body = await res.text();
        if (!res.ok) {
          const err = new Error(`faa ${res.status} for ${url}: ${body.slice(0, 200)}`);
          err.status = res.status;
          if (!RETRYABLE_STATUS.has(res.status)) err.fatal = true;
          throw err;
        }
        try {
          return JSON.parse(body);
        } catch {
          const err = new Error(`faa returned non-JSON for ${url}: ${body.slice(0, 200)}`);
          err.fatal = true;   // a malformed body will be malformed again
          throw err;
        }
      } catch (e) {
        if (e?.fatal) throw e;
        lastErr = new Error(`faa ${describe(e)} for ${url}`);
        if (attempt < TIMING.attempts) await sleep(backoffFor(attempt));
      }
    }

    throw lastErr || new Error(`faa: exhausted every attempt for ${url}`);
  });
  chain = run.then(() => undefined, () => undefined);
  return run;
}

// ---------------------------------------------------------------------
// Parsing. Everything below is a pure function over already-fetched
// data, which is the whole reason scripts/test-faa.js can exercise it
// with no network -- the selection rule AGENTS.md states for the suites
// that guard this codebase's worst bug class.
// ---------------------------------------------------------------------

// The FAA reports delays as prose, not minutes: "31 minutes", "1 hour
// and 15 minutes", "1 hour", "45 min". A market asking whether average
// departure delay exceeds 45 minutes is settled against this number, so
// a parser that silently returns 0 on an unrecognised phrasing settles
// markets wrongly and reports nothing.
//
// Returns null for anything it cannot read. NOT zero -- Number(null) is
// 0 and 0 is finite, which is the trap persona.js hit ("has this at 0c")
// and reentry.js hit (an invented 30-point move). A delay of zero
// minutes and an unparseable delay field are different facts and the
// caller must be able to tell them apart.
// CORRECTED 2026-10-21 by a live capture: THIS FEED SENDS NUMBERS.
//
// BOS was running a ground delay programme and its real fields were
// `avgDelay: 55, maxDelay: 279` -- plain integers, not prose. So the
// hours/minutes regex below is dead code against nasstatus today, and
// the numeric branch is the one that actually runs. Both stay: the
// prose forms cost nothing and the FAA has moved this feed's shape
// before.
//
// The unit is the load-bearing assumption, and the same capture settled
// it. 55 average against 279 worst, on a programme running 17:00Z to
// 03:59Z, is minutes: nobody files an eleven-hour advisory over a
// 55-SECOND average delay.
function parseDelayMinutes(text) {
  if (text === null || text === undefined) return null;
  if (typeof text === 'number') return Number.isFinite(text) ? text : null;
  const s = String(text).trim().toLowerCase();
  if (!s) return null;

  // A bare number is minutes by convention in this feed.
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);

  let total = 0;
  let matched = false;

  const hours = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/);
  if (hours) { total += Number(hours[1]) * 60; matched = true; }

  const mins = s.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/);
  if (mins) { total += Number(mins[1]); matched = true; }

  return matched ? total : null;
}

// ---------------------------------------------------------------------
// WHAT THE REAL RESPONSE LOOKS LIKE (captured 2026-09-30, see fixtures)
//
// `/api/airport-events` returns **one row per AIRPORT**, and the event
// kind is the KEY NAME rather than a `type` string to classify:
//
//   { airportId: 'SNA',
//     groundStop: null, groundDelay: null, arrivalDelay: null,
//     departureDelay: null, deicing: null, airportConfig: null,
//     airportClosure: { ...ten keys... },     // non-null = in effect
//     freeForm: null,
//     airportLongName: 'John Wayne Airport-Orange County',
//     latitude: '33.6763', longitude: '-117.8674' }
//
// That is a better shape than the one this file was first written
// against: there is no classification step at all, so a kind cannot be
// misread. The first version looked for a flat list of events each
// carrying `type`/`reason`/`avgDelay`, found none of those names, and
// returned an EMPTY ARRAY for an airport with a real ground stop in
// effect -- which reads as quiet airspace, the one thing this module's
// own header says it is never entitled to claim. Measured, not reasoned:
// see the transcript in docs/session-notes-2026-09-30.md.
//
// Every non-null value observed carried the identical ten keys
// (id, airportId, createdAt, updatedAt, startTime, endTime, simpleText,
// text, notamNumber, issuedDate), across two different kinds -- so the
// inner shape looks uniform. CONFIDENCE: that is two samples of two
// kinds, both from the NOTAM lane below. The TMI lane's inner shape is
// still unobserved, which is why ALIASES stays tolerant there.

// ---------------------------------------------------------------------
// THE FINDING THAT CHANGES MARKET DESIGN: PRESENCE IS NOT DISRUPTION
//
// Every one of the four events in the first real capture was a STANDING
// ADMINISTRATIVE NOTAM, not an operational event:
//
//   LAX  freeForm        8782h  "CLSD TO NON SKED TRANSIENT GA ACFT"
//   SAN  freeForm        4723h  "CLSD TO NON SKED TRANSIENT GA ACFT"
//   SNA  airportClosure    55h  "DLY 0630-1315"   (the noise curfew)
//   ASE  freeForm            8h  overnight GA restriction, daily
//
// LAX is not closed. It carries a year-long restriction on unscheduled
// transient general aviation. SNA's is a daily curfew. So a market
// asking "will SNA be closed today", settled on `airportClosure !== null`,
// resolves **YES every single day** -- a trivially-YES question, which
// is exactly what Phase 7 exists to stop minting, and it would pay real
// balances and write a permanent forecast_scores row.
//
// And the feed's own classification does not separate them: three of
// those closures arrived under `freeForm` and one under
// `airportClosure`, with identical inner shape and identical `AD AP
// CLSD` text. So the key name cannot be trusted to name the category
// either -- a second, independent reason not to build a market on this
// lane.
//
// Hence LANES. A market may only be built on TMI.
const LANES = Object.freeze({
  // Traffic Management Initiatives: real, dated, operational events.
  // A market may be built on these -- presence genuinely means "in
  // effect right now". None appeared in the first capture, so their
  // inner shape is the thing a busy-day re-capture is for.
  TMI: 'tmi',
  // NOTAMs: mostly standing administrative text. Recorded, never the
  // basis of a market, for the reason above.
  NOTAM: 'notam',
  // Informational: a runway configuration is not a delay at all.
  INFO: 'info',
});

// The event kinds are the response's own key names, so this is a fact
// about the feed rather than a guess -- and a fixed set is what market
// templates branch on. Order is the order the FAA sends them.
const KINDS = Object.freeze({
  GROUND_STOP:     'ground_stop',
  GROUND_DELAY:    'ground_delay',
  AIRPORT_CLOSURE: 'airport_closure',
  FREE_FORM:       'free_form',
  ARRIVAL_DELAY:   'arrival_delay',
  DEPARTURE_DELAY: 'departure_delay',
  AIRPORT_CONFIG:  'airport_config',
  DEICING:         'deicing',
});

// The whole classification, and it is a lookup rather than a regex
// because the response key IS the kind.
const EVENT_FIELDS = Object.freeze({
  groundStop:     { kind: KINDS.GROUND_STOP,     lane: LANES.TMI },
  groundDelay:    { kind: KINDS.GROUND_DELAY,    lane: LANES.TMI },
  arrivalDelay:   { kind: KINDS.ARRIVAL_DELAY,   lane: LANES.TMI },
  departureDelay: { kind: KINDS.DEPARTURE_DELAY, lane: LANES.TMI },
  deicing:        { kind: KINDS.DEICING,         lane: LANES.TMI },
  airportClosure: { kind: KINDS.AIRPORT_CLOSURE, lane: LANES.NOTAM },
  freeForm:       { kind: KINDS.FREE_FORM,       lane: LANES.NOTAM },
  airportConfig:  { kind: KINDS.AIRPORT_CONFIG,  lane: LANES.INFO },
});

// Inner field spellings. The four observed keys are first and certain;
// the rest are documented alternates kept because the TMI lane's own
// inner shape has never been seen. Same two-layer tolerance
// openmeteo.js's pickSeries() uses, for the same reason.
const ALIASES = Object.freeze({
  // `eventTime`/`expTime` are not alternates guessed from docs: they are
  // what the real 2026-10-21 ELM deicing event actually carried, where
  // startTime/endTime were absent entirely. Without them that event
  // parsed with no times at all and no spanHours.
  startsAt: ['startTime', 'StartTime', 'start', 'beginTime', 'effectiveStart', 'eventTime'],
  endsAt:   ['endTime', 'EndTime', 'end', 'expireTime', 'effectiveEnd', 'expTime'],
  reason:   ['text', 'simpleText', 'reason', 'Reason', 'cause', 'message'],
  avgDelay: ['avgDelay', 'averageDelay', 'minDelay', 'avg', 'delay'],
  maxDelay: ['maxDelay', 'maximumDelay', 'max'],
  trend:    ['trend', 'Trend', 'direction'],
  // Observed on the real 2026-10-21 BOS ground-delay programme, which is
  // the only TMI event this parser has ever seen. `impactingCondition`
  // carried "runway construction" where `text` was absent entirely, so it
  // is its own field rather than another spelling of `reason`.
  impactingCondition: ['impactingCondition', 'impacting_condition', 'condition'],
  // The feed's own stable handle for a programme. This is what makes
  // programme tracking possible at all (schema_v86): without it, two
  // sightings an hour apart cannot be known to be the same programme, and
  // the bracketing deduction that read depends on is unavailable.
  programId: ['id', 'programId', 'advisoryId'],
  // The FAA's own upstream publication time. IDENTICAL across both hosts
  // for the same programme, unlike `id` -- see the note on programRows.
  issuedAt: ['sourceTimeStamp', 'createdAt', 'issuedAt'],
  // A real, public, citable URL for the advisory this programme came
  // from. A market that settles on a programme can link the FAA's own
  // notice rather than only our record of it.
  advisoryUrl: ['advisoryUrl', 'advisory_url'],
  programType: ['fadtParamType', 'delayProgramType', 'programType'],
  center: ['center', 'controlCenter', 'facility'],
  // A ground stop can be cancelled before its stated end, which is
  // precisely why `endTime` must never be trusted as evidence on its own.
  // Both spellings appeared, both null, on the real GDP.
  cancelledAt: ['gsCancelReceivedTs', 'gsCancelSourceTs', 'cancelTime', 'canceledAt'],
});

function pick(obj, names) {
  for (const n of names) {
    const v = obj?.[n];
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return null;
}

// The top level is an array of airport rows. Tolerant of one documented
// wrapper shape, because a bare array is cheap to check for and an
// envelope is the obvious way this could change.
function pickAirports(data) {
  if (Array.isArray(data)) return data.filter((r) => r && typeof r === 'object');
  if (data && typeof data === 'object') {
    for (const v of Object.values(data)) {
      if (Array.isArray(v) && v.some((r) => r && typeof r === 'object')) {
        return v.filter((r) => r && typeof r === 'object');
      }
    }
  }
  return [];
}

// One airport row in, zero or more events out -- an airport with both a
// ground stop and a departure delay is genuinely two events, and the
// first version of this file collapsed a whole row into one.
function eventsFromAirport(row) {
  const airport = row?.airportId || row?.airport || null;
  if (!airport) return [];

  const out = [];
  for (const [field, meta] of Object.entries(EVENT_FIELDS)) {
    const e = row[field];
    if (!e || typeof e !== 'object') continue;   // null = not in effect

    const startsAtRaw = pick(e, ALIASES.startsAt);
    const endsAtRaw = pick(e, ALIASES.endsAt);

    out.push({
      airport: String(airport).toUpperCase(),
      airportName: row.airportLongName || null,
      kind: meta.kind,
      lane: meta.lane,
      // Market-relevant only when the lane says so. Carried on the
      // event rather than left for each caller to re-derive, because
      // re-deriving a classification per call site is how this
      // codebase's worst bugs happen.
      tradeable: meta.lane === LANES.TMI,
      reason: pick(e, ALIASES.reason),
      avgDelayMinutes: parseDelayMinutes(pick(e, ALIASES.avgDelay)),
      maxDelayMinutes: parseDelayMinutes(pick(e, ALIASES.maxDelay)),
      trend: pick(e, ALIASES.trend),
      impactingCondition: pick(e, ALIASES.impactingCondition),
      issuedAtRaw: (() => { const v = pick(e, ALIASES.issuedAt); return v === null ? null : String(v); })(),
      advisoryUrl: pick(e, ALIASES.advisoryUrl),
      programType: pick(e, ALIASES.programType),
      center: pick(e, ALIASES.center),
      // Raw strings, for startsAtRaw's reason: the caller decides what to
      // trust. programId is the feed's, not ours, and may be absent --
      // schema_v86's writer falls back to a composed key and says so.
      programId: (() => { const v = pick(e, ALIASES.programId); return v === null ? null : String(v); })(),
      cancelledAtRaw: (() => { const v = pick(e, ALIASES.cancelledAt); return v === null ? null : String(v); })(),
      // Raw, never parsed into a Date. The feed's own time fields are
      // the least confident part of it, and an observer has its own
      // observed_at which is the timestamp settlement actually uses.
      startsAtRaw: startsAtRaw === null ? null : String(startsAtRaw),
      endsAtRaw: endsAtRaw === null ? null : String(endsAtRaw),
      // Hours between the feed's own start and end, when both parse.
      // This is the one number that separates a standing restriction
      // from an event: LAX's ran 8782 hours. Null rather than 0 when
      // either end is unreadable, for parseDelayMinutes' reason.
      spanHours: spanHours(startsAtRaw, endsAtRaw),
      raw: e,
    });
  }
  return out;
}

function spanHours(startRaw, endRaw) {
  if (!startRaw || !endRaw) return null;
  const a = Date.parse(String(startRaw));
  const b = Date.parse(String(endRaw));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return (b - a) / 3600000;
}

function normalizeEvents(data) {
  return pickAirports(data).flatMap(eventsFromAirport);
}

// ---------------------------------------------------------------------
// ANNOUNCED IS NOT IN EFFECT.
//
// The feed carries programmes that have been FILED but have not started.
// Measured on the real BOS ground delay programme: createdAt 11:35:55Z,
// startTime 17:00:00Z -- five and a half hours of advance notice, during
// which `groundDelay` is a non-null object and the airport is running
// normally.
//
// So presence in the feed means "this programme exists", not "this is
// happening now", and an observation that reads presence as disruption
// says BOS had a ground delay at noon when it did not. That is the same
// mistake one level down from the NOTAM lane split: there, presence of a
// standing curfew was read as a closure; here, presence of a filed
// programme is read as a delay. A market asking "will BOS have a ground
// delay between 12:00 and 14:00" would have resolved YES on it.
//
// Unknown start means in effect, and that is a judgement rather than a
// guess: this is a CURRENT-STATE feed, so its default claim about
// anything it lists is "now". Only an explicit future start overrides
// that default.
// ---------------------------------------------------------------------
function isInEffect(event, at = new Date()) {
  const t = at instanceof Date ? at.getTime() : Date.parse(String(at));
  const start = event?.startsAtRaw ? Date.parse(String(event.startsAtRaw)) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(t)) return true;
  return start <= t;
}

// ---------------------------------------------------------------------
// Aggregates. Every one of these reads `tradeable` rather than counting
// whatever is present, because presence is not disruption.
// ---------------------------------------------------------------------

function eventsFor(events, airport) {
  const a = String(airport || '').toUpperCase();
  return (events || []).filter((e) => e.airport === a);
}

// TMI only, by construction. Asking `hasKind(events, 'SNA',
// 'airport_closure')` returns false even when the curfew NOTAM is
// present, and that is the point: the honest answer to "is SNA shut" on
// an ordinary day is no.
function hasProgram(events, airport, kind) {
  return eventsFor(events, airport).some((e) => e.tradeable && e.kind === kind);
}

// Every NOTAM on an airport, tradeable or not -- recorded so an
// observation is a full account of what the feed said, and so the
// distinction is auditable rather than silently dropped at parse time.
function noticesFor(events, airport) {
  return eventsFor(events, airport).filter((e) => e.lane === LANES.NOTAM);
}

// Null when nothing tradeable reported a delay, never 0. An airport
// with a ground stop and no stated minutes is a real state and is not
// the same fact as an airport running on time.
// Null when nothing stated a number, never 0 -- parseDelayMinutes' rule,
// applied to the aggregate so the three delay columns cannot disagree
// about what "no stated delay" means.
function maxOf(values) {
  const n = (values || []).filter((m) => typeof m === 'number' && Number.isFinite(m));
  return n.length ? Math.max(...n) : null;
}

function worstDelayMinutes(events, airport) {
  const mins = eventsFor(events, airport)
    .filter((e) => e.tradeable)
    .flatMap((e) => [e.avgDelayMinutes, e.maxDelayMinutes])
    .filter((m) => typeof m === 'number' && Number.isFinite(m));
  return mins.length ? Math.max(...mins) : null;
}

// DISTINCT AIRPORTS, not events -- an airport with a ground stop and a
// departure delay is one airport in trouble. The first version of this
// file's own test passed on a fixture where the two rules happened to
// agree, so the divergence is now asserted explicitly.
function airportsWithPrograms(events) {
  return new Set(
    (events || []).filter((e) => e.tradeable).map((e) => e.airport),
  ).size;
}

// ---------------------------------------------------------------------
// PROGRAMME ROWS -- the sophistication an hourly observer cannot have.
//
// An observation is a SAMPLE: "at 16:50 BOS had a ground delay". A
// programme is an INTERVAL: "this specific ground delay, id f308c058,
// was in effect". The distinction is what lets sparse polling prove
// something about an unpolled moment.
//
// The deduction schema_v86 draws from these rows is PERSISTENCE, not the
// feed's own timestamps: one programme seen in effect at 16:50 and still
// in effect, same id, at 20:00 was in effect at 18:00, because these are
// continuous intervals rather than instantaneous events. That argument
// needs no trust in `endTime` at all -- which matters, because this
// file's own confidence note names the time fields as its least reliable
// part, and a ground stop can be cancelled before its stated end.
//
// The stated start/end still travel, for display and for audit, but
// nothing settles on them.
//
// Only the TMI lane. A standing NOTAM is an interval too -- LAX's ran
// 8,782 hours -- and tracking it as a programme would invite exactly the
// trivially-YES market the lane split exists to refuse.
// ---------------------------------------------------------------------
function programRows(events, at = new Date()) {
  return (events || [])
    .filter((e) => e.tradeable)
    .map((e) => ({
      // Whether it was actually happening when we looked, not merely
      // filed. schema_v86 brackets on the in-effect sightings only.
      in_effect: isInEffect(e, at),
      airport: e.airport,
      kind: e.kind,
      // RECORDED FOR AUDIT, AND DELIBERATELY NOT THE IDENTITY.
      //
      // `id` is a per-response surrogate, not a stable handle for a
      // programme. Measured: the SAME BOS ground delay programme came
      // back as f308c058-... from nasstatus and d7ba7245-... from the
      // alpha host in the same minute, while `createdAt`,
      // `sourceTimeStamp` and `updatedAt` were byte-identical on both.
      // So it is a database key on the FAA's side, and keying on it
      // would mint a fresh programme row on every poll, no two sightings
      // would ever be known to be the same programme, and schema_v86's
      // bracketing deduction would be a silent no-op -- working code
      // that can never fire. Identity is composed in SQL from
      // starts_at_raw/issued_at_raw instead, in one place.
      program_id: e.programId,
      issued_at_raw: e.issuedAtRaw,
      advisory_url: e.advisoryUrl,
      program_type: e.programType,
      center: e.center,
      starts_at_raw: e.startsAtRaw,
      ends_at_raw: e.endsAtRaw,
      cancelled_at_raw: e.cancelledAtRaw,
      avg_delay_minutes: e.avgDelayMinutes,
      max_delay_minutes: e.maxDelayMinutes,
      impacting_condition: e.impactingCondition,
      reason: e.reason,
    }));
}

// ---------------------------------------------------------------------
// The settlement record. `observed_at` is OURS, never the feed's: the
// feed has no history, so our own observation timestamp is the only
// thing a market can be settled against.
//
// Reports levels and never an outcome. Threshold polarity lives in
// agents/lib/threshold.js and has been got wrong six times in this
// codebase by being re-derived locally; a test scans this row's own keys
// for above/below/outcome/yes/direction.
// ---------------------------------------------------------------------
function observationRow(airport, events, observedAt = new Date()) {
  const at = observedAt instanceof Date ? observedAt : new Date(observedAt);
  const mine = eventsFor(events, airport);
  const tradeable = mine.filter((e) => e.tradeable);
  // IN EFFECT, not merely filed. See isInEffect above: the five-hour
  // announcement lead on a real GDP is long enough to span an entire
  // market window.
  const programs = tradeable.filter((e) => isInEffect(e, at));
  const announced = tradeable.filter((e) => !isInEffect(e, at));
  return {
    airport: String(airport || '').toUpperCase(),
    observed_at: at.toISOString(),
    ground_stop: programs.some((e) => e.kind === KINDS.GROUND_STOP),
    ground_delay: programs.some((e) => e.kind === KINDS.GROUND_DELAY),
    arrival_delay: programs.some((e) => e.kind === KINDS.ARRIVAL_DELAY),
    departure_delay: programs.some((e) => e.kind === KINDS.DEPARTURE_DELAY),
    deicing: programs.some((e) => e.kind === KINDS.DEICING),
    // Delay figures come from the IN-EFFECT programmes only, for the
    // same reason the flags do. avg and max are kept apart rather than
    // flattened: 279 is a question about one flight's tail and 55 is a
    // question about the typical flight, and those are different markets.
    worst_delay_minutes: maxOf(programs.flatMap((e) => [e.avgDelayMinutes, e.maxDelayMinutes])),
    avg_delay_minutes: maxOf(programs.map((e) => e.avgDelayMinutes)),
    max_delay_minutes: maxOf(programs.map((e) => e.maxDelayMinutes)),
    impacting_condition: programs.map((e) => e.impactingCondition).find((c) => c) || null,
    program_count: programs.length,
    // Filed, not yet started. Recorded because it is real information --
    // an announced GDP is a genuine forecast signal about the hours
    // ahead -- and kept out of every field above because it is not
    // disruption yet.
    announced_count: announced.length,
    // Recorded, and deliberately kept apart from every field above.
    notice_count: noticesFor(events, airport).length,
    events: mine,
  };
}

// ---------------------------------------------------------------------
// HTTP entry point.
// ---------------------------------------------------------------------

// Throws rather than returning [] when no path answers. An empty array
// would read as "no airport in the United States has a delay", which
// this function is never entitled to claim.
async function airportEvents() {
  const tried = [];
  let lastErr = null;

  for (const path of EVENT_PATHS) {
    const url = `${NAS_BASE}${path}`;
    tried.push(path);
    try {
      return normalizeEvents(await request(url));
    } catch (e) {
      lastErr = e;
      if (e?.status === 404) continue;   // fall through to the next candidate
      throw e;
    }
  }

  throw new Error(
    `faa: no event path answered (tried ${tried.join(', ')}): ${lastErr?.message || 'unknown'}`,
  );
}

module.exports = {
  airportEvents,
  normalizeEvents, eventsFromAirport, pickAirports,
  parseDelayMinutes, spanHours,
  eventsFor, hasProgram, noticesFor, worstDelayMinutes, airportsWithPrograms,
  observationRow, programRows, isInEffect, maxOf,
  KINDS, LANES, EVENT_FIELDS, ALIASES, EVENT_PATHS, NAS_BASE, TIMING, RETRYABLE_STATUS,
};
