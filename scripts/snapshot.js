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
}
main().catch((e) => { console.error(e.message); process.exit(1); });
