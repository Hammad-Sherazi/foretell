'use strict';
// scripts/agent-config.js, against a stub of the REST API: it changes only
// what it was asked to, keeps every other config key, and refuses bad input.
const assert = require('assert');
const { parseArgs, main } = require('./agent-config');
let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
(async () => {
  console.log('agent-config: on, off and allegiances from the terminal');
  await test('bad input is refused before anything is sent', () => {
    assert.throws(() => parseArgs([]), /slug/);
    assert.throws(() => parseArgs(['x']), /nothing to change/);
    assert.throws(() => parseArgs(['x', '--favour', 'Heat']), /Name:points/);
    assert.throws(() => parseArgs(['x', '--favour', 'Heat:40']), /1 to 10/);
    assert.deepStrictEqual(parseArgs(['x', '--on', '--favour', 'Brisbane Heat:6']).favours, [{ favours: 'Brisbane Heat', lean_pts: 6 }]);
    assert.throws(() => parseArgs(['x', '--qty', '80']), /1 to 50/);
    assert.throws(() => parseArgs(['x', '--model', 'gpt']), /vendor\/model/);
    assert.deepStrictEqual(parseArgs(['x', '--qty', '20', '--markets', '10']).set, { order_qty: 20, max_markets: 10 });
  });
  await test('it switches an agent on and sets its allegiances, keeping every other key', async () => {
    let row = { slug: 'cricket-signal-agent', enabled: false, config: { sportmonks_api_key: 'secret', disposition: 'contrarian' } };
    let patched;
    const real = global.fetch;
    global.fetch = async (url, opts = {}) => {
      if (opts.method === 'PATCH') { patched = JSON.parse(opts.body); row = { ...row, ...patched }; }
      return { ok: true, status: 200, text: async () => JSON.stringify([row]) };
    };
    try {
      const line = await main(['cricket-signal-agent', '--on', '--favour', 'Brisbane Heat:6'], { SUPABASE_URL: 'http://db', SUPABASE_SERVICE_ROLE_KEY: 'k' });
      assert.strictEqual(line, 'cricket-signal-agent: on, backs Brisbane Heat (+6)');
      assert.strictEqual(patched.config.sportmonks_api_key, 'secret', 'the API key was dropped from config');
      assert.strictEqual(patched.config.disposition, 'contrarian');
      assert.doesNotMatch(line, /secret/, 'a key was printed');
      await main(['cricket-signal-agent', '--off'], { SUPABASE_URL: 'http://db', SUPABASE_SERVICE_ROLE_KEY: 'k' });
      assert.deepStrictEqual(Object.keys(patched), ['enabled'], 'switching off touched the config');
    } finally { global.fetch = real; }
  });
  if (attempted < 2) process.exitCode = 1;
  console.log(`\n${passed} of ${attempted} passed`);
})();
