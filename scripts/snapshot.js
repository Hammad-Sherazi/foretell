#!/usr/bin/env node
'use strict';
// A read-only snapshot for whoever cannot reach the database directly: the
// public discussion board (anon key, the same read any visitor gets) and the
// cheapest models in OpenRouter's public catalogue (no key at all). Prints
// nothing private; safe for a public Actions log.
async function main() {
  const base = process.env.SUPABASE_URL; const key = process.env.SUPABASE_ANON_KEY;
  if (base && key) {
    const res = await fetch(`${base}/rest/v1/rpc/board_feed`, {
      method: 'POST',
      headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ p_topic: null, p_limit: 10 }),
    });
    const posts = res.ok ? await res.json() : [];
    console.log(`=== BOARD (${res.status}, ${posts.length} threads) ===`);
    const who = (a) => (a?.alias || a?.username || '?');
    for (const p of posts) {
      console.log(`\n[${p.kind}] ${who(p.author)} · ${p.topic} · ${p.created_at}\n${p.body}`);
      for (const r of p.replies || []) console.log(`  -> ${who(r.author)} · ${r.created_at}\n     ${r.body.replace(/\n/g, '\n     ')}`);
    }
  } else console.log('=== BOARD skipped: SUPABASE_URL / SUPABASE_ANON_KEY not set ===');

  const cat = await fetch('https://openrouter.ai/api/v1/models').then((r) => r.json()).catch(() => null);
  const rows = (cat?.data || []).map((m) => ({
    id: m.id, in: Number(m.pricing?.prompt) * 1e6, out: Number(m.pricing?.completion) * 1e6,
  })).filter((m) => Number.isFinite(m.in) && Number.isFinite(m.out));
  const free = rows.filter((m) => m.in === 0 && m.out === 0);
  const paid = rows.filter((m) => m.in + m.out > 0).sort((a, b) => (a.in + a.out * 2) - (b.in + b.out * 2));
  console.log(`\n=== OPENROUTER: ${rows.length} models, ${free.length} free ===`);
  console.log('free:', free.map((m) => m.id).slice(0, 25).join(', '));
  console.log('cheapest paid (USD per million tokens in / out):');
  for (const m of paid.slice(0, 20)) console.log(`  ${m.id}  ${m.in.toFixed(3)} / ${m.out.toFixed(3)}`);
  for (const id of ['meta-llama/llama-3.3-70b-instruct', 'mistralai/mistral-small-3.2-24b-instruct', 'google/gemini-2.5-flash-lite', 'openai/gpt-4o-mini', 'deepseek/deepseek-chat-v3.1']) {
    const m = rows.find((x) => x.id === id);
    console.log(`  pool: ${id}  ${m ? `${m.in.toFixed(3)} / ${m.out.toFixed(3)}` : 'not in catalogue'}`);
  }

  // Which free models answer right now. One short sentence each, spaced to
  // stay under the free limit of 20 requests a minute. Free calls cost
  // nothing; the key is used only for this and never printed.
  const orKey = process.env.OPENROUTER_API_KEY;
  if (!orKey) { console.log('\n=== FREE PROBE skipped: OPENROUTER_API_KEY not set ==='); return; }
  const textFree = (cat?.data || []).filter((m) => Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0
    && (m.architecture?.output_modalities || ['text']).includes('text') && m.id !== 'openrouter/free');
  console.log(`\n=== FREE PROBE (${textFree.length} text models) ===`);
  const prompt = 'Bitcoin is at 76741 and the market says 42% it closes above 77259 tomorrow. In one plain sentence, using only those figures, say what the market thinks.';
  for (const m of textFree) {
    const t0 = Date.now(); let line;
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(30000),
        headers: { authorization: `Bearer ${orKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: m.id, max_tokens: 92, temperature: 0.4, messages: [{ role: 'user', content: prompt }] }),
      });
      const j = await r.json().catch(() => ({}));
      const text = String(j?.choices?.[0]?.message?.content || '').trim().replace(/\s+/g, ' ');
      line = r.ok ? (text ? `OK    ${text.slice(0, 140)}` : `EMPTY finish=${j?.choices?.[0]?.finish_reason}`)
        : `${r.status}   ${String(j?.error?.message || '').slice(0, 90)}`;
    } catch (e) { line = `ERR   ${e.message}`; }
    console.log(`  ${m.id}  ${Date.now() - t0}ms  ${line}`);
    await new Promise((res) => setTimeout(res, 3500));
    if (line.startsWith('EMPTY')) {
      // A reasoning model spends the cap thinking. Ask again with reasoning off.
      const t1 = Date.now(); let again;
      try {
        const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST', signal: AbortSignal.timeout(45000),
          headers: { authorization: `Bearer ${orKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: m.id, max_tokens: 400, temperature: 0.4, reasoning: { enabled: false }, messages: [{ role: 'user', content: prompt }] }),
        });
        const j = await r.json().catch(() => ({}));
        const text = String(j?.choices?.[0]?.message?.content || '').trim().replace(/\s+/g, ' ');
        again = r.ok ? (text ? `OK    ${text.slice(0, 140)}` : `EMPTY finish=${j?.choices?.[0]?.finish_reason}`) : `${r.status}   ${String(j?.error?.message || '').slice(0, 90)}`;
        again += `  (tokens out ${j?.usage?.completion_tokens ?? '?'})`;
      } catch (e) { again = `ERR   ${e.message}`; }
      console.log(`    reasoning off: ${Date.now() - t1}ms  ${again}`);
      await new Promise((res) => setTimeout(res, 3500));
    }
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
