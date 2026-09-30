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
// **This file has never made a real request.** nasstatus.faa.gov is
// unreachable from the build sandbox (403 at the egress proxy, the same
// policy that blocks esm.sh and api.open-meteo.com). Endpoint paths and
// every field name below come from documentation, not from a response
// this code has seen.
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

// Candidate paths, in preference order. Which one is live is part of
// what capture-faa-fixtures.js exists to establish; asking in order and
// falling through on a 404 costs one extra request on a cold path and
// removes a single point of guesswork.
const EVENT_PATHS = [
  '/api/airport-status-information',
  '/api/airport-events',
];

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

// Normalised event kinds. Deliberately a small fixed set: it is what
// market templates branch on, and a set that grows with whatever string
// the FAA happened to send is a set nothing can be tested against.
const KINDS = Object.freeze({
  GROUND_STOP: 'ground_stop',
  GROUND_DELAY: 'ground_delay',
  CLOSURE: 'closure',
  ARRIVAL_DELAY: 'arrival_delay',
  DEPARTURE_DELAY: 'departure_delay',
  DEICING: 'deicing',
  ADVISORY: 'advisory',
});

// Matched in order, so the most specific phrasing wins. "Ground Delay
// Program" contains "delay" and must not fall through to a generic
// delay classification.
const KIND_PATTERNS = [
  [/ground\s*stop|\bgs\b/i, KINDS.GROUND_STOP],
  [/ground\s*delay|\bgdp\b/i, KINDS.GROUND_DELAY],
  [/clos(ed|ure)/i, KINDS.CLOSURE],
  [/deic/i, KINDS.DEICING],
  [/arrival/i, KINDS.ARRIVAL_DELAY],
  [/departure/i, KINDS.DEPARTURE_DELAY],
];

function classifyKind(...texts) {
  const joined = texts.filter(Boolean).join(' ');
  for (const [re, kind] of KIND_PATTERNS) {
    if (re.test(joined)) return kind;
  }
  return KINDS.ADVISORY;
}

// Field-name tolerance, the same idea as openmeteo.js's pickSeries and
// for the same reason: the documentation and the live feed have
// disagreed before. Each list is tried in order and the first present,
// non-empty value wins.
const ALIASES = {
  airport: ['airport', 'Airport', 'airportCode', 'IATA', 'ICAO', 'Name', 'name', 'ident'],
  kind: ['type', 'Type', 'eventType', 'delayType', 'status', 'Status'],
  reason: ['reason', 'Reason', 'cause', 'Cause', 'message', 'Message', 'text'],
  avgDelay: ['avgDelay', 'AvgDelay', 'averageDelay', 'avg', 'delay', 'Delay'],
  maxDelay: ['maxDelay', 'MaxDelay', 'maximumDelay', 'max'],
  startsAt: ['startTime', 'StartTime', 'start', 'beginTime', 'effectiveStart'],
  endsAt: ['endTime', 'EndTime', 'end', 'expireTime', 'effectiveEnd'],
};

function pick(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const n of names) {
    const v = obj[n];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

// Find the event array wherever it is. The documented shapes disagree
// about nesting -- a bare array, `{ events: [...] }`,
// `{ AirportStatusInformation: { Delay: [...] } }` -- so walk the object
// and take the first array of objects rather than depending on one.
//
// Depth-limited and breadth-first so a deeply nested coincidence cannot
// beat the real payload, and it refuses to guess on a non-object.
function pickEvents(data) {
  if (Array.isArray(data)) return data.filter((e) => e && typeof e === 'object');
  if (!data || typeof data !== 'object') return [];

  const queue = [{ node: data, depth: 0 }];
  while (queue.length) {
    const { node, depth } = queue.shift();
    if (depth > 4) continue;
    for (const key of Object.keys(node)) {
      const v = node[key];
      if (Array.isArray(v) && v.some((e) => e && typeof e === 'object')) {
        return v.filter((e) => e && typeof e === 'object');
      }
      if (v && typeof v === 'object') queue.push({ node: v, depth: depth + 1 });
    }
  }
  return [];
}

// One raw event -> one normalised record, or null if it carries no
// airport at all (which makes it unattributable and therefore useless
// for a market about a specific airport).
//
// `raw` is kept deliberately. The FAA's own time fields are the piece
// this file is least confident about -- "until 2100Z", local vs Zulu,
// sometimes absent -- so no timestamp is INVENTED here. A caller that
// needs a real instant uses the observation time recorded by the
// observer, which is a fact we own, rather than a string we guessed at.
function normalizeEvent(raw) {
  const airport = pick(raw, ALIASES.airport);
  if (!airport) return null;

  const kindText = pick(raw, ALIASES.kind);
  const reason = pick(raw, ALIASES.reason);

  return {
    airport: String(airport).trim().toUpperCase().slice(0, 8),
    kind: classifyKind(kindText, reason),
    reason: reason === undefined ? null : String(reason),
    avgDelayMinutes: parseDelayMinutes(pick(raw, ALIASES.avgDelay)),
    maxDelayMinutes: parseDelayMinutes(pick(raw, ALIASES.maxDelay)),
    startsAtRaw: pick(raw, ALIASES.startsAt) ?? null,
    endsAtRaw: pick(raw, ALIASES.endsAt) ?? null,
    raw,
  };
}

function normalizeEvents(data) {
  return pickEvents(data).map(normalizeEvent).filter(Boolean);
}

// ---------------------------------------------------------------------
// Reads over a normalised snapshot. These are what a factory and a
// signal agent actually call, and each is a pure function so the
// market-deciding half is testable without the feed.
// ---------------------------------------------------------------------

function eventsFor(events, airport) {
  const code = String(airport || '').trim().toUpperCase();
  return events.filter((e) => e.airport === code);
}

function hasKind(events, airport, kind) {
  return eventsFor(events, airport).some((e) => e.kind === kind);
}

// The worst delay currently reported for an airport, across every event
// naming it, on whichever of avg/max is present.
//
// Returns null rather than 0 when nothing is reported. "No delay
// programme is active" and "a delay programme reporting zero minutes"
// are different claims, and only the second is a number -- the same
// distinction market_participants() draws by returning no row rather
// than a zero for an untouched market.
function worstDelayMinutes(events, airport) {
  const vals = eventsFor(events, airport)
    .flatMap((e) => [e.maxDelayMinutes, e.avgDelayMinutes])
    .filter((v) => v !== null && v !== undefined && Number.isFinite(v));
  return vals.length ? Math.max(...vals) : null;
}

// How many distinct airports currently have a programme of any
// delay-ish kind. This is the count-vs-threshold shape
// news_mention_count already established, and poissonThresholdFor() can
// price it directly.
function airportsWithPrograms(events) {
  const kinds = new Set([KINDS.GROUND_STOP, KINDS.GROUND_DELAY, KINDS.CLOSURE]);
  return new Set(events.filter((e) => kinds.has(e.kind)).map((e) => e.airport)).size;
}

// The row an hourly observer records, and the reason this module exists
// in this shape. See the architectural note in the header: the feed
// keeps no history, so what we saw when we looked IS the settlement
// record. `observed_at` is ours, not the FAA's.
//
// Deliberately NOT polarity-aware. A market may ask "above 45 minutes"
// or "below 45 minutes" and agents/lib/threshold.js is the one place
// that decides which -- duplicating that judgement here is precisely how
// this codebase produced the same polarity bug in six places.
function observationRow(airport, events, observedAt = new Date()) {
  return {
    airport: String(airport).trim().toUpperCase(),
    observed_at: observedAt.toISOString(),
    ground_stop: hasKind(events, airport, KINDS.GROUND_STOP),
    ground_delay: hasKind(events, airport, KINDS.GROUND_DELAY),
    closure: hasKind(events, airport, KINDS.CLOSURE),
    worst_delay_minutes: worstDelayMinutes(events, airport),
    event_count: eventsFor(events, airport).length,
  };
}

// ---------------------------------------------------------------------
// HTTP entry point. Falls through EVENT_PATHS on a 404 so a moved
// endpoint costs one extra request rather than an outage, and throws
// with every path it tried when none of them answered -- an empty array
// here would read as "no airport in the United States has a delay",
// which is a claim this function is never entitled to make.
// ---------------------------------------------------------------------
async function airportEvents() {
  const tried = [];
  for (const p of EVENT_PATHS) {
    const url = `${NAS_BASE}${p}`;
    try {
      const data = await request(url);
      return { events: normalizeEvents(data), source: url, fetchedAt: new Date().toISOString() };
    } catch (e) {
      tried.push(`${p}: ${e.message.slice(0, 120)}`);
      if (e?.status !== 404) throw e;   // a real failure is not a fall-through
    }
  }
  throw new Error(`faa: no event endpoint answered. Tried -- ${tried.join(' | ')}`);
}

module.exports = {
  airportEvents,
  normalizeEvents, normalizeEvent, pickEvents,
  parseDelayMinutes, classifyKind,
  eventsFor, hasKind, worstDelayMinutes, airportsWithPrograms,
  observationRow,
  KINDS, ALIASES, EVENT_PATHS, NAS_BASE, TIMING, RETRYABLE_STATUS,
};
