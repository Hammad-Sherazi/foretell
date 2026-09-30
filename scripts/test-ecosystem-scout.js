// scripts/test-ecosystem-scout.js
//
//   node scripts/test-ecosystem-scout.js
//
// The scout handler end to end, with the network and the database
// stubbed at fetch.
//
// scripts/test-ecosystem.js covers the judgment helpers in isolation and
// scripts/test-gdelt-retry.js covers the transport. Neither covers the
// wiring between them, and the wiring is what the first production run
// failed to exercise: it returned `recorded: 0`, so
// record_entity_observation was never once called with a real argument
// list. An RPC nobody has called is an RPC nobody has tested, and the
// two entities that did succeed both legitimately matched zero articles,
// which looks identical to a write path that is silently broken.
//
// So this suite drives the handler with articles that DO match and
// asserts on the arguments that reach the RPC.

const assert = require('assert');
const runEcosystemScout = require('../agents/ecosystem-scout');
const { TIMING } = require('../agents/lib/gdelt');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;
const REAL_TIMING = { ...TIMING };
TIMING.minIntervalMs = 0;      // pacing has its own suite; this one is about wiring

const SUPABASE = 'https://db.invalid';
const ARGS = { supabaseUrl: SUPABASE, headers: {}, config: { force: true } };

// A Monday 09:00 UTC, which is the scout's default weekly slot.
const DUE = new Date('2026-09-14T09:00:00Z');

function article(title, url, seendate = '20260915T083000Z') {
  return { title, url, domain: 'example.com', seendate, language: 'English' };
}

// entities: rows watchlist_entities returns.
// gdelt: query -> array of articles, or an Error to throw.
// rpcResult: optional (fn, args) -> throw to simulate a rejected write.
function stub({ entities, gdelt, rpcResult }) {
  const rpcCalls = [];
  global.fetch = async (url, options = {}) => {
    const ok = (text) => ({ status: 200, ok: true, text: async () => text });

    if (url.startsWith('https://api.gdeltproject.org/')) {
      const query = decodeURIComponent(new URL(url).searchParams.get('query'));
      const hit = gdelt[query];
      if (hit === undefined) throw new Error(`test stub has no GDELT fixture for ${query}`);
      if (hit instanceof Error) throw hit;
      return ok(JSON.stringify({ articles: hit }));
    }

    if (url.includes('/rest/v1/watchlist_entities')) return ok(JSON.stringify(entities));

    if (url.includes('/rest/v1/rpc/record_entity_observation')) {
      const args = JSON.parse(options.body);
      rpcCalls.push(args);
      if (rpcResult) { const e = rpcResult(args); if (e) return { status: 400, ok: false, text: async () => e }; }
      return ok('');
    }

    throw new Error(`test stub got an unexpected URL: ${url}`);
  };
  return rpcCalls;
}

(async () => {
  console.log('\nthe write path the first production run never reached');

  await test('a matching headline becomes one record_entity_observation call', async () => {
    const rpcCalls = stub({
      entities: [{ id: 'e1', name: 'Kalshi', kind: 'company', search_query: 'Kalshi' }],
      gdelt: { Kalshi: [article('Kalshi raises a Series C', 'https://example.com/a')] },
    });
    const result = await runEcosystemScout(ARGS);

    assert.strictEqual(rpcCalls.length, 1);
    assert.deepStrictEqual(rpcCalls[0], {
      p_entity_id: 'e1',
      p_source: 'gdelt',
      p_source_url: 'https://example.com/a',
      p_kind: 'funding',
      p_summary: 'Kalshi raises a Series C',
      p_observed_at: '2026-09-15T08:30:00.000Z',
    });
    assert.strictEqual(result.recorded, 1);
    assert.strictEqual(result.checked, 1);
    assert.deepStrictEqual(result.errors, []);
  });

  await test('the per-entity report counts returned, relevant and recorded separately', async () => {
    // returned-minus-relevant is the only signal that an entity's query
    // is too noisy to be worth keeping, so it has to survive the filter.
    stub({
      entities: [{ id: 'e1', name: 'MCP', kind: 'standard', search_query: 'MCP' }],
      gdelt: {
        MCP: [
          article('MCP adoption grows across tooling', 'https://example.com/a'),
          article('Local cricket side wins the county final', 'https://example.com/b'),
          article('Another unrelated engineering post', 'https://example.com/c'),
        ],
      },
    });
    const result = await runEcosystemScout(ARGS);
    assert.deepStrictEqual(result.entities[0], {
      entity: 'MCP', query: 'MCP', returned: 3, relevant: 1, recorded: 1,
    });
  });

  console.log('\none entity failing must not take the run with it');

  await test('a GDELT failure is collected and the other entities still record', async () => {
    // Exactly the 15 September shape: nine entities erroring, two fine.
    const rpcCalls = stub({
      entities: [
        { id: 'e1', name: 'Kalshi', kind: 'company', search_query: 'Kalshi' },
        { id: 'e2', name: 'Polymarket', kind: 'company', search_query: 'Polymarket' },
      ],
      gdelt: {
        Kalshi: new TypeError('fetch failed'),
        Polymarket: [article('Polymarket launches a new feature', 'https://example.com/p')],
      },
    });
    const result = await runEcosystemScout(ARGS);

    assert.strictEqual(result.checked, 1, 'the failed entity should not count as checked');
    assert.strictEqual(result.recorded, 1);
    assert.strictEqual(rpcCalls.length, 1);
    assert.strictEqual(result.errors.length, 1);
    assert.match(result.errors[0], /^Kalshi: /);
  });

  await test('a rejected write is an error, not a thrown run', async () => {
    const rpcCalls = stub({
      entities: [{ id: 'e1', name: 'Kalshi', kind: 'company', search_query: 'Kalshi' }],
      gdelt: { Kalshi: [article('Kalshi partners with a broker', 'https://example.com/a')] },
      rpcResult: () => 'permission denied for function record_entity_observation',
    });
    const result = await runEcosystemScout(ARGS);

    assert.strictEqual(rpcCalls.length, 1);
    assert.strictEqual(result.recorded, 0);
    assert.strictEqual(result.errors.length, 1);
    assert.match(result.errors[0], /Kalshi <https:\/\/example\.com\/a>: .*permission denied/);
  });

  await test('a watchlist that will not load ends the run with an error, not a crash', async () => {
    global.fetch = async (url) => {
      if (url.includes('watchlist_entities')) return { status: 500, ok: false, text: async () => 'boom' };
      throw new Error('should not have got past the watchlist');
    };
    const result = await runEcosystemScout(ARGS);
    assert.strictEqual(result.checked, 0);
    assert.match(result.errors[0], /^load watchlist: /);
  });

  console.log('\nthe weekly gate');

  await test('an off-cycle run touches nothing at all', async () => {
    global.fetch = async () => { throw new Error('the gate let a request through'); };
    const result = await runEcosystemScout({
      supabaseUrl: SUPABASE, headers: {},
      config: { day_of_week: DUE.getUTCDay(), hour: (DUE.getUTCHours() + 3) % 24 },
    });
    assert.match(result.skipped, /weekly/);
    assert.strictEqual(result.checked, 0);
  });

  await test('force overrides the gate -- which is how the first run happened', async () => {
    const rpcCalls = stub({
      entities: [{ id: 'e1', name: 'Kalshi', kind: 'company', search_query: 'Kalshi' }],
      gdelt: { Kalshi: [article('Kalshi raises again', 'https://example.com/a')] },
    });
    const result = await runEcosystemScout({ ...ARGS, config: { force: true, hour: 3 } });
    assert.strictEqual(result.skipped, null);
    assert.strictEqual(rpcCalls.length, 1);
  });

  console.log('\nnot running away with the watchlist');

  await test('max_entities caps one run', async () => {
    const entities = ['a', 'b', 'c'].map((n, i) => ({ id: `e${i}`, name: n, kind: 'company', search_query: n }));
    stub({ entities, gdelt: { a: [], b: [], c: [] } });
    const result = await runEcosystemScout({ ...ARGS, config: { force: true, max_entities: 2 } });
    assert.strictEqual(result.checked, 2);
    assert.strictEqual(result.entities.length, 2);
  });

  global.fetch = realFetch;
  Object.assign(TIMING, REAL_TIMING);
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
