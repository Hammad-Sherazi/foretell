'use strict';
// THE GUARDRAIL (docs/vision.md): Foretell is an agentic prediction market and
// never a betting board. If this fails, change the feature, not the test.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { RULE, bettingLanguage, checkRpc } = require('../agents/lib/guardrail');
const { weighChoices, decideChoice, checkBasis, bind } = require('../agents/lib/choices');

const { stamp } = require('../agents/lib/provenance');
const sources = [stamp('a form table')];

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
const uncomment = (l) => l.replace(/^\s*(\/\/|\*|\/\*).*$/, '').replace(/\s\/\/ .*$/, '');

let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

// Names somebody else chose, or arithmetic nobody reads on the site. Each is a
// pattern for the line, so a new sentence in the same file is still caught.
const EXCUSED = [
  // The one plain statement that balances are not real money, word for word.
  [/^(public\/app\.js|api\/v1\/\[resource\]\.js)$/, /Balances on Foretell are not real money\. They can\\?'t be bought or cashed out\./],
  [/^agents\/lib\/oddsapi\.js$/, /./],                       // The Odds API's own client: its field names
  [/^agents\/lib\/guardrail\.js$/, /./],                     // the list itself
  [/^lib\/devig\.js$/, /./],                                // arithmetic on decimal prices; prints nothing
  [/^api\/v1\/\[resource\]\.js$/, /'It is not a betting board\.'|'Use gambling language/],   // stating the rule
  [/^agents\/lib\/championship\.js$/, /\bstake\b/],          // race credits, a variable
  [/^agents\/lib\/board\.js$/, /'(?:cricket|sports)-odds-signal'/],
  [/^agents\/sports-odds-signal\.js$/, /'sports-odds-agent'|odds fetch:|The Odds API|bk\.bookmaker/],
];
const excused = (file, line) => EXCUSED.some(([f, l]) => f.test(file) && l.test(line));

(async () => {
  console.log('the guardrail: a signal, never a betting board');

  await test('gambling language is caught, and ordinary forecasting language is not', () => {
    for (const s of ['I put 4 on them at 56c', 'a small bet on Heat', 'the odds favour YES', 'staking 20 points', 'Bookmakers make it 60%',
      'a sure thing', 'big payout if right', 'I wager NO', 'a forecast that paid off', 'a real-money-adjacent call', 'put your money where the claim is', "a punter's pick"]) assert.ok(bettingLanguage(s), `missed: ${s}`);
    for (const s of ['at odds with the forecast', 'better than the market', 'took YES at 56', 'mistake', 'alphabet', 'stakeholders meet',
      'priced at 40%', 'no real money is involved', 'put 60% on the form model']) assert.strictEqual(bettingLanguage(s), null, `refused: ${s}`);
  });

  await test('no fixed sentence in an agent, a page, an API or a template breaks the rule', () => {
    const scan = [...files('agents'), ...files('lib'), ...files('api'), ...files('templates'), ...files('mcp-server')]
      .filter((f) => /\.(js|mjs|md)$/.test(f) && !f.includes('node_modules'))
      .concat('public/app.js', 'public/index.html', 'public/manifest.json', 'package.json');
    assert.ok(scan.length > 80, `only ${scan.length} files found, so this is checking nothing`);
    const hits = [];
    for (const f of scan) {
      read(f).split('\n').forEach((raw, i) => {
        const line = uncomment(raw);
        // Code: only what sits inside a string or on a page can be read by anyone.
        const hit = bettingLanguage(line.replace(/require\([^)]*\)/g, '').replace(/[\w.]*\b(?:p_)?stake_points\b/g, ''));
        if (hit && !excused(f, raw)) hits.push(`${f}:${i + 1} "${hit}"`);
      });
    }
    assert.deepStrictEqual(hits, [], hits.join('\n        '));
  });

  await test('text that breaks the rule cannot be published, whoever wrote it', async () => {
    assert.throws(() => checkRpc('submit_thesis', { p_title: 'ok', p_body: 'the odds are good' }), /guardrail/);
    assert.throws(() => checkRpc('post_to_board', { p_body: 'I bet on Heat' }), /guardrail/);
    checkRpc('submit_thesis', { p_title: 'ok', p_body: 'YES is 60% likely on the form table' });
    const F = require('../agents/lib/foretell');
    const M = require('../agents/lib/moltbook');
    const real = global.fetch; let sent = 0;
    global.fetch = async () => { sent++; return new Response('{}', { status: 200 }); };
    try {
      await assert.rejects(F.postComment('http://x', {}, { marketId: 'm', accountId: 'a', body: 'a cheeky punt' }), /guardrail/);
      await assert.rejects(F.rpc('http://x', {}, 'post_to_board', { p_body: 'easy money' }), /guardrail/);
      await assert.rejects(M.createPost('k', { submolt: 's', title: 'Odds', content: 'x' }), /guardrail/);
    } finally { global.fetch = real; }
    assert.strictEqual(sent, 0, 'something was sent before it was refused');
  });

  await test('every model call carries the rule, and a sentence that breaks it is refused', () => {
    const llm = read('agents/lib/llm.js');
    const sends = (llm.match(/messages: \[/g) || []).length;
    const ruled = (llm.match(/messages: \[\{ role: 'user', content: `\$\{RULE\}/g) || []).length;
    assert.ok(sends > 0 && sends === ruled, `${sends} model requests, ${ruled} carrying the rule`);
    const others = files('agents').filter((f) => f.endsWith('.js') && f !== 'agents/lib/llm.js' && /messages: \[|chat\/completions/.test(read(f).replace(/^\s*\/\/.*$/gm, '')));
    assert.deepStrictEqual(others, [], `a model is called outside llm.js: ${others}`);
    assert.match(RULE, /not a betting board/);
    const { judgeThesisSentence } = require('../agents/lib/llm');
    assert.strictEqual(typeof judgeThesisSentence, 'function');
    assert.match(llm, /if \(bettingLanguage\(text\)\) return no\('betting_language'\)/);
    assert.match(read('agents/lib/model-decider.js'), /if \(bettingLanguage\(reason\)\)/);
  });

  await test('an order needs evidence that supports that side at that price', () => {
    const ev = 'a form table with ten matches';
    const order = (o) => () => checkBasis({ side: 'buy', outcome: 'YES', price: 50, ...o });
    assert.throws(order({}), /no evidence/);
    assert.throws(order({ basis: { evidence: 'hunch', yesPct: 90 } }), /no evidence/);
    assert.throws(order({ basis: { evidence: ev, sources } }), /neither side/);
    assert.throws(order({ basis: { evidence: ev, sources, favours: 'NO' } }), /points to NO/);
    assert.throws(order({ basis: { evidence: ev, sources, yesPct: 40 } }), /costs more/);
    assert.throws(order({ outcome: 'NO', price: 60, basis: { evidence: ev, sources, yesPct: 60 } }), /costs more/);
    order({ basis: { evidence: ev, sources, yesPct: 60 } })();
    order({ outcome: 'NO', price: 39, basis: { evidence: ev, sources, yesPct: 60 } })();
    order({ basis: { evidence: ev, sources, favours: 'YES' } })();
    assert.throws(order({ basis: { evidence: ev, yesPct: 60 } }), /no source/);
    order({ side: 'sell' })();
  });

  await test('placeOrder refuses before anything is sent', async () => {
    const F = require('../agents/lib/foretell');
    const real = global.fetch; let sent = 0;
    global.fetch = async () => { sent++; return new Response('{}', { status: 200 }); };
    try {
      await assert.rejects(F.placeOrder('http://x', {}, { marketId: 'm', outcome: 'YES', side: 'buy', price: 50, qty: 1 }), /guardrail/);
    } finally { global.fetch = real; }
    assert.strictEqual(sent, 0);
  });

  // schema_v125: the database asks for the evidence too, and shows it.
  await test('an order carries its evidence to the database, and still lands before that migration is applied', async () => {
    const F = require('../agents/lib/foretell');
    const real = global.fetch; let old = false; let orders = [];
    global.fetch = async (u, o) => {
      if (!String(u).includes('/rpc/place_order')) return new Response(JSON.stringify([{ status: 'open', yes_price: 50, closes_at: new Date(Date.now() + 9e6) }]), { status: 200 });
      const body = JSON.parse(o.body); orders.push(body);
      return old && 'p_basis' in body ? new Response('{"code":"PGRST202"}', { status: 404 }) : new Response('{"id":"o"}', { status: 200 });
    };
    const send = (basis) => { orders = []; return F.placeOrder('http://x', {}, { marketId: 'm', outcome: 'YES', side: 'buy', price: 50, qty: 1, basis }); };
    const evidence = 'a form table with ten matches';
    try {
      await send({ evidence, sources, yesPct: 60 });
      assert.deepStrictEqual(orders.map((b) => b.p_basis), [{ evidence, sources: JSON.parse(JSON.stringify(sources)), yes_pct: 60 }]);
      await send({ evidence, sources, favours: 'YES' });
      assert.strictEqual(orders[0].p_basis.favours, 'YES');
      await assert.rejects(send({ evidence: 'the bookmakers have them at short odds', sources, yesPct: 60 }), /guardrail/);
      assert.deepStrictEqual(orders, [], 'evidence that reads like a betting board was sent');
      old = true;
      await send({ evidence, sources, yesPct: 60 });
      assert.deepStrictEqual(orders.map((b) => 'p_basis' in b), [true, false]);
    } finally { global.fetch = real; }
  });

  await test('every order in the fleet states its basis, and only the market maker quotes without a view', () => {
    let calls = 0; const bare = []; const makers = [];
    for (const f of files('agents').filter((x) => x.endsWith('.js'))) {
      const src = read(f).replace(/^\s*\/\/.*$/gm, '');
      if (f !== 'agents/lib/choices.js' && /role: 'liquidity'/.test(src)) makers.push(f);
      if (/rpc\([^)]*'place_order/.test(src) && f !== 'agents/lib/foretell.js') bare.push(`${f} goes around placeOrder`);
      for (const m of src.matchAll(/(?<!function )\bplaceOrder\((?!\))/g)) {
        calls++;
        const call = src.slice(m.index).split(/\}\)+;/)[0];
        if (!/\bbasis\b/.test(call) || (f !== 'agents/market-maker.js' && !/\bsources\b|basis: choice\.basis/.test(call))) bare.push(`${f}: ${call.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    assert.ok(calls >= 20, `only ${calls} orders found, so this is checking nothing`);
    assert.deepStrictEqual(bare, []);
    assert.deepStrictEqual(makers, ['agents/market-maker.js']);
  });

  await test('the choices step weighs yes, no and waiting, and a poor record raises the bar', async () => {
    const good = decideChoice({ yesPct: 62, outcome: 'YES', marketYes: 55 });
    assert.ok(good.go); assert.match(good.note, /YES is 62% likely.*NO is 38% likely.*or wait/);
    assert.strictEqual(bettingLanguage(good.note), null);
    assert.ok(!decideChoice({ outcome: 'YES', marketYes: 55 }).go, 'acted with no evidence');
    assert.ok(!decideChoice({ favours: 'NO', outcome: 'YES', marketYes: 55 }).go, 'acted against its evidence');
    const poor = { settled: 10, right: 3 };
    const real = global.fetch;
    assert.ok(!decideChoice({ yesPct: 62, outcome: 'YES', marketYes: 55, record: poor }).go, 'a poor record changed nothing');
    assert.ok(decideChoice({ yesPct: 70, outcome: 'YES', marketYes: 55, record: poor }).go);
    try {
      bind(async () => [...Array(7).fill({ result: 'missed_it' }), ...Array(3).fill({ result: 'called_it' })]);
      const w = await weighChoices({ accountId: 'a' }, { marketId: 'm', marketYes: 55, outcome: 'YES', yesPct: 62, evidence: 'a form table', sources });
      assert.ok(!w.go && /3 of its last 10/.test(w.reason), JSON.stringify(w));
      bind(async () => { throw new Error('down'); });
      global.fetch = async (u) => new Response(String(u).includes('markets?id=eq.') ? '[{"status":"open","yes_price":55}]' : '[]', { status: 200 });
      const blind = await weighChoices({ accountId: 'a' }, { marketId: 'm', marketYes: 55, outcome: 'YES', yesPct: 62, evidence: 'a form table', sources });
      assert.ok(blind.go && blind.basis.yesPct === 62, 'an unreadable record stopped a supported call');
    } finally { bind(require('../agents/lib/foretell').restGet); global.fetch = real; }
  });

  await test('following a team can never reach an order or a published chance', () => {
    const src = read('agents/lib/fandom.js').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(src, /placeOrder|place_order|postComment|submitThesis/);
    // Nor a published chance: a followed side is a sentence, never points.
    for (const f of files('agents').filter((x) => x.endsWith('.js'))) {
      assert.doesNotMatch(read(f).replace(/^\s*\/\/.*$/gm, ''), /lean_pts|applyLean/, `${f} moves a reading toward a side`);
    }
  });

  await test('no agent opens a market on a race, and nobody can put points on a challenge', () => {
    assert.doesNotMatch(read('agents/race-steward.js').replace(/^\s*\/\/.*$/gm, ''), /createTemplatedMarket|propose_market/);
    for (const f of files('agents').filter((x) => x.endsWith('.js'))) assert.doesNotMatch(read(f), /p_stake_points/, f);
    assert.doesNotMatch(read('public/app.js'), /p_stake_points/);
    const sql = read('supabase/schema_v120_no_points_on_challenges.sql');
    assert.match(sql, /before insert or update on public\.challenges/);
  });

  await test('the site leads with the probability, not with a button to buy', () => {
    const app = read('public/app.js');
    const card = app.slice(app.indexOf('function MarketCard('), app.indexOf('homepage ----'));
    assert.ok(card.length > 500);
    assert.doesNotMatch(card, /placeOrder|mc-side|Buy/);
    assert.match(card, /likelyWords/);
    const page = app.slice(app.indexOf('function MarketDetail('));
    assert.ok(page.indexOf('ThesisSection') < page.indexOf('OrderBookPanel'), 'the order book comes before the evidence');
  });

  await test('balances are described plainly in the agreed places, and "play money" nowhere', () => {
    const app = read('public/app.js');
    const line = "Balances on Foretell are not real money. They can't be bought or cashed out.";
    assert.ok(app.includes(`const BALANCE_NOTE = "${line}"`), 'the plain statement changed or went missing');
    const body = (name) => { const i = app.indexOf(`function ${name}(`); assert.ok(i > 0, name); return app.slice(i, app.indexOf('\n}\n', i)); };
    for (const page of ['SeasonRules', 'AboutPage']) assert.match(body(page), /\$\{BALANCE_NOTE\}/, `${page} does not say it`);
    assert.match(app, /No email, no card\. <a href="#\/about"/, 'sign-up does not link to it');
    assert.match(body('BuildAnAgent'), /starts with a \$1,000 balance\. <a href="#\/about"/, 'the agent page does not link to it');
    assert.match(app, /<footer class="site-footer">.*#\/about/, 'the footer does not link to it');
    assert.ok(read('api/v1/[resource].js').replace(/\\'/g, "'").includes(line), 'the API contract does not say it');
    const spoken = [...files('api'), ...files('agents')].filter((f) => f.endsWith('.js')).concat('public/app.js', 'public/index.html', 'public/manifest.json');
    assert.ok(spoken.length > 50, `only ${spoken.length} files read`);
    for (const f of spoken) assert.doesNotMatch(read(f).replace(/^\s*(\/\/|\*).*$/gm, ''), /play[- ]money/i, f);
  });

  if (attempted < 12) { process.exitCode = 1; console.log(`only ${attempted} tests ran`); }
  console.log(`\n${passed} of ${attempted} passed`);
})();
