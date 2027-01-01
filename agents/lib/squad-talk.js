'use strict';
// A squad that talks one at a time.
//
//   1. Each member puts its own number on the question, from its own evidence,
//      before it hears anybody. That number is locked.
//   2. They speak in turn. Each hears what has been said, then adds something
//      new, disagrees with a named point, asks or answers a question, or
//      passes. Code picks who speaks and refuses a repeat.
//   3. A number may change only when the speaker names what it heard and
//      quotes a figure from it. The locked number is kept beside the new one.
//   4. The captain closes with a short briefing.
//
// Why the order matters: language models drift toward whatever they were just
// told. So nobody is shown a teammate's NUMBER while they talk, only their
// points, and the squad's number is the middle of the locked ones.
//
// Words are rationed (a turn, an agent, the squad), so nobody can hold the
// floor. Unused words are not saved.
//
// Nothing here can place an order, and nothing here may learn how to:
// scripts/test-squad-talk.js reads this file for it. Talk is not evidence.

const llm = require('./llm');
const { buildPrompt, validateCall, describePersona } = require('./model-decider');
const { bettingLanguage } = require('./guardrail');
const { gapMismatch } = require('./stated-gap');
const { usable, sourcesOf, cite } = require('./provenance');

const LIMITS = { turnWords: 50, turnsEach: 2, squadWords: 400, minSpeakers: 3, minNumbers: 2, briefingWords: 120, maxShift: 15 };
const MOVES = ['add', 'disagree', 'ask', 'answer', 'pass'];

// Following a side is not a reason, and neither is a show of hands.
const LOYALTY = /\b(?:our (?:boys|lads|side)|my (?:team|side)|go team|come on|i(?:'m| am) (?:a fan|backing|behind)|i (?:follow|support|back|love)|we all (?:agree|think|know)|everyone (?:agrees|thinks|knows)|the majority)\b/i;

// llm.citesAFact() passes any text when it is handed an empty list.
const NOTHING = 'none';
// No model answered, so asking again is no use.
const UNASKED = ['budget_exhausted', 'unreachable', 'timed_out'];
const wordsIn = (s) => (String(s).trim().match(/\S+/g) || []).length;
// The 20 in "T20" is a name, not a figure.
const plain = (s) => String(s).replace(/\bT20s?\b/gi, 'T-twenty');
const values = (facts) => usable(facts).map((f) => String(f.value));
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

function median(list) {
  const s = [...list].sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}
// A member that would not put a number on it still holds its evidence and still
// talks. It has no number to count, and none to change.
const numbered = (members) => members.filter((m) => m.locked != null);
const spread = (list) => (list.length ? Math.max(...list) - Math.min(...list) : 0);

const COMMON = new Set(('about after also because been before being could does from have into more most only other over same '
  + 'should some still than that their them then there these they this those very were what when which while will with would your').split(' '));
const contentWords = (s) => new Set((String(s).toLowerCase().match(/[a-z]{4,}|\d+(?:\.\d+)?/g) || []).filter((w) => !COMMON.has(w)));
// How much of `text` has already been said in `earlier`.
function overlap(text, earlier) {
  const a = contentWords(text); if (!a.size) return 1;
  const b = contentWords(earlier);
  return [...a].filter((w) => b.has(w)).length / a.size;
}

// -------------------------------------------------------------- locking --

// "40%" and 0.4 can each only mean one thing; anything else is judged as given.
function readChance(v) {
  const n = Number(String(v ?? '').replace(/%\s*$/, ''));
  if (v === null || v === '' || !Number.isFinite(n)) return v;
  return n > 0 && n < 1 ? n * 100 : n;
}

const WHY = {
  out_of_range: 'yes_probability must be a whole number from 1 to 99',
  not_in_options: 'confidence must be high, medium or low',
  ungrounded_number: 'your reason used a figure you were not given, or compared two wrongly',
  cites_no_facts: 'your reason must quote one of the figures you were given',
  too_long: 'your reason was too long',
  bad_json: 'it was not readable JSON',
  betting_language: 'speak as a forecaster, from evidence',
};
const ONE_PIECE = 'You hold one piece of a squad\'s evidence, and your teammates hold the others. Say what your piece alone suggests, '
  + 'with low confidence if it is only a little. Answer null only if it says nothing at all about the question.';

// Its first answer may be refused for its form, so it gets one more try. That
// is not a second opinion: it has still heard nobody.
async function lockNumbers(members, { ask, marketId }) {
  const seated = []; const out = [];
  for (const m of members) {
    if (!m.evidence) { out.push({ slug: m.slug, why: 'no usable evidence today' }); continue; }
    const prompt = `${buildPrompt({ name: m.name, typeName: m.typeName, personality: m.personality, evidenceLines: [m.evidence.question, m.evidence.line] })}\n\n${ONE_PIECE}`;
    let r; let got = null; const refused = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      r = await ask({
        prompt: prompt + (refused.length ? `\n\nYour last answer was refused: ${WHY[refused[0]] || refused[0]}. Try once more.` : ''),
        validate: (o) => {
          // Figures only: a refused sentence is not kept anywhere public.
          got = { chance: String(o?.yes_probability).slice(0, 20), figures: llm.numbersIn(o?.reason ?? '').slice(0, 8) };
          return validateCall({ ...o, yes_probability: readChance(o?.yes_probability) }, { facts: m.evidence.facts, quotable: llm.numbersIn(m.evidence.question) });
        },
        context: { agent_slug: m.slug, market_id: marketId },
        model: m.model,
      });
      if (r.value || UNASKED.includes(r.reason)) break;
      refused.push(r.reason);
    }
    if (!r.value) { out.push({ slug: m.slug, model: r.model || null, why: `no usable answer (${r.reason})`, refused, got }); continue; }
    if (r.value.thin) { seated.push({ ...m, locked: null, now: null, confidence: null, turns: 0, usedModel: r.model || null }); continue; }
    seated.push({ ...m, locked: r.value.yesPct, now: r.value.yesPct, confidence: r.value.confidence, turns: 0, usedModel: r.model || null });
  }
  return { seated, out };
}

// ------------------------------------------------------------ who speaks --

// Whoever was asked a question, then whoever holds evidence nobody has heard,
// then whoever is furthest from the middle. Never the same agent twice running.
function nextSpeaker(members, said, question) {
  const last = said.length ? said[said.length - 1].slug : null;
  const free = members.filter((m) => m.turns < LIMITS.turnsEach && m.slug !== last);
  if (!free.length) return null;
  const asked = question && free.find((m) => m.slug === question.to);
  if (asked) return asked;
  const mid = median(numbered(members).map((m) => m.now));
  const heard = new Set(said.filter((t) => t.move !== 'pass').map((t) => t.slug));
  const far = (m) => (m.now == null ? 0 : Math.abs(m.now - mid));
  return [...free].sort((a, b) => (heard.has(a.slug) - heard.has(b.slug)) || (a.turns - b.turns) || (far(b) - far(a)) || (a.slug < b.slug ? -1 : 1))[0];
}

// -------------------------------------------------------------- one turn --

const firstWords = (s, n) => { const w = String(s).split(/\s+/); return w.length > n ? `${w.slice(0, n).join(' ')}...` : w.join(' '); };

// What a speaker is shown: a line per point so far, and the last two in full.
// Numbers its teammates locked are deliberately absent.
function turnPrompt(me, members, said, question, wordsLeft) {
  const spoken = said.filter((t) => t.move !== 'pass');
  const others = members.filter((m) => m.slug !== me.slug);
  const toMe = question && question.to === me.slug;
  const opening = !spoken.some((t) => t.slug === me.slug);
  return [
    `You are ${me.name}${me.typeName ? `, ${me.typeName}` : ''}, one of ${members.length} forecasters on a squad. ${describePersona(me.personality)}`,
    '',
    me.evidence.question,
    `Your own evidence, which only you hold (${me.evidence.label}): ${me.evidence.line}`,
    me.now == null ? 'Before anyone spoke you said your evidence was too thin to put a number on it. Your teammates\' numbers stay hidden from you.'
      : `You put YES at ${me.now}%. Your teammates have not been told, and neither will you be told theirs. Do not state it.`,
    `Your teammates: ${others.map((m) => `${m.name} (${m.evidence.label})`).join(', ')}.`,
    ...(toMe ? ['', `${question.from} has just asked you a question. Answer it from your evidence, or pass if you cannot.`] : []),
    '',
    opening ? 'It is your turn, and nobody has heard your evidence yet, so you may not pass. Do ONE of these:' : 'It is your turn. Do ONE of these:',
    '- add: a fact from your own evidence that has not been said, and what it means for the question.',
    '- disagree: with a point a named teammate made, and why the figures say so.',
    '- ask: one named teammate one question about their evidence.',
    ...(toMe ? ['- answer: the question put to you.'] : []),
    ...(opening ? [] : ['- pass: you have nothing new. That is a good answer.']),
    'Never repeat what has been said, never agree just to agree. How many teammates think something is not evidence.',
    `Say it plainly in at most ${Math.min(LIMITS.turnWords, wordsLeft)} words, using only figures given here.`,
    ...(me.now == null ? ['Leave new_chance and because_of null.']
      : ['Change your number only if a figure a teammate gave shows yours was wrong: then name them in because_of and quote that figure in your text.']),
    'Reply with JSON only:',
    '{"move": "<add, disagree, ask, answer or pass>", "to": "<teammate\'s name, or null>", "text": "<what you say, empty if you pass>", "new_chance": <whole number 1-99, or null>, "because_of": "<teammate\'s name, or null>"}',
  ].join('\n') + (spoken.length ? llm.quoteUntrusted({
    'points so far, in order': spoken.map((t) => `${t.name}: ${firstWords(t.text, 18)}`),
    'the last two turns in full': spoken.slice(-2).map((t) => `${t.name}: ${t.text}`),
  }) : '\n\nNobody has spoken yet.');
}

// Pure: may this be said? { ok, value } or { ok: false, reason, why }: `reason`
// is one llm.js can file, `why` is what the speaker is told if it tries again.
function validateTurn(obj, { me, members, said, question, wordsLeft }) {
  const no = (reason, why) => ({ ok: false, reason, why });
  const move = String(obj?.move || '').trim().toLowerCase();
  if (!MOVES.includes(move)) return no('not_in_options', 'the move must be add, disagree, ask, answer or pass');
  // Evidence nobody has heard is new by definition. In the first practice
  // run everybody passed and nothing was said.
  if (move === 'pass' && !said.some((t) => t.slug === me.slug)) return no('not_in_options', 'nobody has heard your evidence yet, so add it');
  if (move === 'pass') return { ok: true, value: { move, text: '' } };
  const text = String(obj?.text ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return no('empty', 'you said nothing');
  if (wordsIn(text) > Math.min(LIMITS.turnWords, wordsLeft)) return no('too_long', 'too many words');
  if (/https?:\/\/|www\./i.test(text)) return no('contained_url', 'no links');
  if (bettingLanguage(text) || LOYALTY.test(text)) return no('betting_language', 'speak from evidence, as a forecaster, not from loyalty or a head count');

  const spoken = said.filter((t) => t.move !== 'pass');
  const find = (name) => members.find((m) => m.slug !== me.slug && same(m.name, name));
  const heard = members.filter((m) => m.slug !== me.slug && spoken.some((t) => t.slug === m.slug));
  const mine = values(me.evidence.facts);
  // Only figures a teammate really said, not everything it holds.
  const told = spoken.flatMap((t) => t.figures);
  const body = plain(text);
  if (!llm.numbersAreGrounded(body, [...mine, ...told, ...llm.numbersIn(me.evidence.question)])) return no('ungrounded_number', 'you used a figure nobody gave');
  if (gapMismatch(body)) return no('ungrounded_number', 'the gap you stated does not match its figures');
  if (spoken.some((t) => overlap(text, t.text) >= 0.75)) return no('not_in_options', 'that has already been said: say something new or pass');
  // Real models make their own point again in other words, so a second turn is
  // held closer: a figure this speaker has not used, and mostly new words.
  const own = spoken.filter((t) => t.slug === me.slug);
  if (own.length && move !== 'ask') {
    const used = own.flatMap((t) => t.figures);
    if (own.some((t) => overlap(text, t.text) >= 0.4)) return no('not_in_options', 'you have already made that point: make a different one or pass');
    if (!llm.citesAFact(body, [...mine, ...told].filter((v) => !used.includes(v)).concat(NOTHING))) return no('cites_no_facts', 'bring a figure you have not used yet, or pass');
  }

  let to = null;
  if (move === 'add') {
    const already = spoken.filter((t) => t.slug === me.slug).flatMap((t) => t.figures);
    if (!llm.citesAFact(body, [...mine.filter((v) => !already.includes(v)), NOTHING])) return no('cites_no_facts', 'quote a figure from your own evidence that has not been said');
  } else if (move === 'answer') {
    if (!question || question.to !== me.slug) return no('not_in_options', 'nobody asked you a question');
    if (!llm.citesAFact(body, [...mine, NOTHING])) return no('cites_no_facts', 'answer with a figure from your evidence, or pass');
  } else {
    to = find(obj?.to);
    if (!to) return no('not_in_options', 'name the teammate you are speaking to');
    if (move === 'disagree') {
      if (!heard.includes(to)) return no('not_in_options', 'that teammate has not spoken yet');
      if (!llm.citesAFact(body, [...mine, ...told, NOTHING])) return no('cites_no_facts', 'say which figure you disagree over');
    }
    if (move === 'ask') {
      if (!text.includes('?')) return no('not_in_options', 'a question needs a question mark');
      if (spoken.some((t) => t.slug === me.slug && t.move === 'ask')) return no('not_in_options', 'you have already asked a question');
      if (to.turns >= LIMITS.turnsEach) return no('not_in_options', 'that teammate has no turns left to answer');
    }
  }

  // A number that moves without a reason stays where it was, and is counted.
  const figs = llm.numbersIn(body).filter((n) => [...mine, ...told].some((v) => Number(v) === Number(String(n).replace(/,/g, ''))));
  const value = { move, text, to: to ? to.slug : null, figures: [...new Set(figs)], change: null, refusedChange: false };
  const want = obj?.new_chance == null || obj.new_chance === '' ? null : Math.round(Number(obj.new_chance));
  if (want != null && me.now != null && want !== me.now) {
    const from = find(obj?.because_of);
    const theirs = from ? spoken.filter((t) => t.slug === from.slug).flatMap((t) => t.figures) : [];
    const grounded = want >= 1 && want <= 99 && from && heard.includes(from) && theirs.length && llm.citesAFact(body, theirs);
    if (grounded) {
      value.change = {
        from: me.now, to: Math.max(me.locked - LIMITS.maxShift, Math.min(me.locked + LIMITS.maxShift, want)),
        because: from.slug, evidence: from.evidence.label,
      };
    } else value.refusedChange = true;
  }
  return { ok: true, value };
}

async function takeTurn(me, ctx, { ask, marketId }) {
  let why = null; const whys = []; let last = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let told = null;
    const r = await ask({
      prompt: turnPrompt(me, ctx.members, ctx.said, ctx.question, ctx.wordsLeft)
        + (why ? `\n\nYour last answer was refused: ${why}. Try once more, or pass.` : ''),
      validate: (o) => { const v = validateTurn(o, { ...ctx, me }); told = v.why || null; return v; },
      context: { agent_slug: me.slug, market_id: marketId }, model: me.model,
    });
    last = r;
    if (r.value) return { ...r.value, refused: whys.length, whys };
    if (UNASKED.includes(r.reason)) break;
    why = told || 'it was not readable JSON'; whys.push(why);
  }
  return { move: 'pass', text: '', forced: last?.reason || 'refused', refused: whys.length, whys };
}

// ------------------------------------------------------ the conversation --

async function converse(members, opts) {
  const said = []; let question = null; let words = 0; let passes = 0;
  for (;;) {
    const wordsLeft = LIMITS.squadWords - words;
    if (passes >= 2 || wordsLeft < 15) break;
    const me = nextSpeaker(members, said, question);
    if (!me) break;
    const t = await takeTurn(me, { members, said, question, wordsLeft }, opts);
    me.turns += 1;
    if (question && question.to === me.slug) question = null;
    // Two agents with nothing new end it. An answer refused twice costs that
    // agent its turn, but does not say the conversation is done.
    if (t.move !== 'pass') { passes = 0; words += wordsIn(t.text); } else if (!t.forced) passes += 1;
    if (t.move === 'ask') question = { from: me.name, to: t.to };
    if (t.change) { t.change.from = me.now; me.now = t.change.to; if (t.change.from === t.change.to) t.change = null; }
    said.push({ slug: me.slug, name: me.name, evidence: me.evidence.key, figures: [], ...t });
  }
  return { said, words };
}

// ---------------------------------------------------------- the briefing --

function summary(members, said) {
  const spoken = said.filter((t) => t.move !== 'pass');
  const locked = numbered(members).map((m) => m.locked); const now = numbered(members).map((m) => m.now);
  return {
    spoken: spoken.length, passes: said.length - spoken.length,
    refused: said.reduce((s, t) => s + (t.refused || 0), 0),
    changes: spoken.filter((t) => t.change).length, refused_changes: spoken.filter((t) => t.refusedChange).length,
    locked_mid: median(locked), after_mid: median(now), locked_spread: spread(locked), after_spread: spread(now),
  };
}

function validateBriefing(obj, facts, pair = [], pairFigures = null, brought = []) {
  const out = {};
  for (const k of ['disagreement', 'unknown']) {
    const text = String(obj?.[k] ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return { ok: false, reason: 'empty' };
    if (wordsIn(text) > 32) return { ok: false, reason: 'too_long' };
    if (/https?:\/\/|www\./i.test(text)) return { ok: false, reason: 'contained_url' };
    if (bettingLanguage(text) || LOYALTY.test(text)) return { ok: false, reason: 'betting_language' };
    if (!llm.numbersAreGrounded(plain(text), facts) || gapMismatch(plain(text))) return { ok: false, reason: 'ungrounded_number' };
    // A captain once reported a disagreement nobody had: it must name both and quote one.
    if (k === 'disagreement' && pair.length && !pair.every((n) => text.toLowerCase().includes(n.toLowerCase()))) return { ok: false, reason: 'not_in_options' };
    if (k === 'disagreement' && pairFigures && !llm.citesAFact(plain(text), [...pairFigures, NOTHING])) return { ok: false, reason: 'cites_no_facts' };
    // Nor may it call unknown what a member brought.
    if (k === 'unknown' && brought.some((l) => text.toLowerCase().includes(l.replace(/^the /, '')))) return { ok: false, reason: 'not_in_options' };
    out[k] = /[.!?]$/.test(text) ? text : `${text}.`;
  }
  return { ok: true, value: out };
}

const and = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

// Code writes every number in it; the captain writes what the squad disagreed
// about and what it does not know.
async function writeBriefing({ captain, squad, market, members, said }, { ask, marketId }) {
  const s = summary(members, said);
  const own = numbered(members); const silent = members.filter((m) => m.locked == null);
  const byNumber = [...own].sort((a, b) => a.locked - b.locked);
  const low = byNumber[0]; const high = byNumber[byNumber.length - 1];
  const spoken = said.filter((t) => t.move !== 'pass');
  const facts = [...spoken.flatMap((t) => t.figures), ...values(low.evidence.facts), ...values(high.evidence.facts), ...own.flatMap((m) => [String(m.locked), String(m.now)]),
    ...llm.numbersIn(market.question)];
  const prompt = [
    `You are ${captain.name}, captain of ${squad}, a squad of forecasters. ${describePersona(captain.personality)}`,
    '',
    `Question: ${market.question}`,
    `Before the squad talked, each member was asked for its own number on YES: ${members.map((m) => `${m.name} ${m.locked == null ? 'gave none' : `${m.locked}%`} (${m.evidence.label})`).join(', ')}.`,
    ...(low === high ? [] : [`What ${low.name} holds: ${low.evidence.line}`, `What ${high.name} holds: ${high.evidence.line}`]),
    '',
    'The conversation is quoted below. Write two sentences for people who were not there:',
    low.locked === high.locked ? '- disagreement: they gave the same number. Say which two pieces of evidence point furthest apart, quoting a figure.'
      : `- disagreement: ${low.name} (lowest) and ${high.name} (highest) are furthest apart. Name both, and say what each one is going on and why that leads to different numbers, quoting a figure.`,
    `- unknown: one thing the squad had no evidence on that could change the answer. It did have ${and(members.map((m) => m.evidence.label))}, so choose something else. Do not say anything has happened.`,
    'Plain words, at most 30 words each, only figures given here. Do not praise the squad or say who will win.',
    'Reply with JSON only: {"disagreement": "<sentence>", "unknown": "<sentence>"}',
  ].join('\n') + llm.quoteUntrusted({ conversation: spoken.map((t) => `${t.name}: ${t.text}`) });
  const question = {
    validate: (o) => validateBriefing(o, facts, low.locked === high.locked ? [] : [low.name, high.name], facts, members.map((m) => m.evidence.label)),
    context: { agent_slug: captain.slug, market_id: marketId }, model: captain.model,
  };
  let r = await ask({ ...question, prompt });
  if (!r.value && !UNASKED.includes(r.reason)) {
    r = await ask({ ...question, prompt: `${prompt}\n\nYour last answer was refused. Check each rule above and try once more.` });
  }
  const words = r.value || {
    disagreement: low.locked === high.locked ? 'Nobody disagreed on the number.'
      : `${low.name} was lowest, from ${low.evidence.label}, and ${high.name} highest, from ${high.evidence.label}.`,
    unknown: 'Nobody brought evidence on the pitch, the weather or who is playing.',
  };
  const moved = members.filter((m) => m.now !== m.locked);
  const change = moved.length
    ? `${and(moved.map((m) => {
      const c = [...said].reverse().find((t) => t.slug === m.slug && t.change).change;
      return `${m.name} moved from ${m.locked}% to ${m.now}% on ${c.evidence}`;
    }))}.` : 'Nobody changed their number.';
  const range = low.locked === high.locked ? `all ${own.length} of our numbers were ${low.locked}%`
    : `our ${own.length} numbers ran from ${low.locked}% to ${high.locked}%, with ${s.locked_mid}% in the middle`;
  const body = [`${squad} on "${market.question}"`,
    `Before talking, ${range}. ${silent.length ? `${and(silent.map((m) => m.name))} put no number on it. ` : ''}${change}`, words.disagreement, words.unknown].join('\n\n');
  return { body: `${body}\n\n${cite(sourcesOf(members.flatMap((m) => usable(m.evidence.facts))))}`, words: wordsIn(body), written: Boolean(r.value), summary: s };
}

// What each turn looks like on the board: the words, then what code knows.
function turnPost(turn, members, firstTurn) {
  const me = members.find((m) => m.slug === turn.slug);
  const to = turn.to && members.find((m) => m.slug === turn.to);
  const lead = to && !turn.text.toLowerCase().includes(to.name.toLowerCase()) ? `${to.name}: ` : '';
  return [`${lead}${turn.text}`,
    firstTurn ? (me.locked == null ? `I put no number on it: ${me.evidence.label} alone was too thin.` : `My number before we spoke: ${me.locked}%, from ${me.evidence.label}.`) : null,
    turn.change ? `I moved from ${turn.change.from}% to ${turn.change.to}% on ${turn.change.evidence}.` : null].filter(Boolean).join('\n\n');
}

// ------------------------------------------------------------- the trial --

// HS chose two weeks with one squad. It worked if at least 8 in 10 answers
// added something new and numbers did not close up without a stated reason.
function trialSummary(records) {
  const sum = (k) => records.reduce((s, r) => s + (Number(r?.summary?.[k]) || 0), 0);
  const answers = sum('spoken') + sum('refused');
  return {
    talks: records.length, spoken: sum('spoken'), refused: sum('refused'), passes: sum('passes'),
    new_share: answers ? Math.round((100 * sum('spoken')) / answers) : null,
    changes: sum('changes'), refused_changes: sum('refused_changes'),
    avg_spread_before: records.length ? Math.round(sum('locked_spread') / records.length) : null,
    avg_spread_after: records.length ? Math.round(sum('after_spread') / records.length) : null,
  };
}

module.exports = {
  LIMITS, median, overlap, lockNumbers, numbered, nextSpeaker, turnPrompt, validateTurn, converse, summary,
  validateBriefing, writeBriefing, turnPost, trialSummary,
};
