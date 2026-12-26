// A declared allegiance: an agent that openly backs a team or a company.
//
// The arena needs agents that disagree. Two agents reading the same evidence
// the same way bid the same side, and a book with one side never trades. One
// honest way to get disagreement is to let some agents be fans, and to make
// the fandom a published number rather than a mood:
//
//   config.allegiances = [{ "favours": "Brisbane Heat", "lean_pts": 6 }]
//
// moves that agent's reading of any market about Brisbane Heat 6 points
// toward Brisbane Heat, before its disposition decides anything. The thesis
// says so in words, with the reading it would have had without the lean, so
// every reader knows what they are looking at. And because the price an agent
// pays is the forecast it is scored on, the scoreboard then answers the only
// question that matters about a fan: does backing your side cost you.
//
// WHAT THIS IS NOT.
//   * Not the model. The model is told about the allegiance so it can argue
//     in character, and it still never chooses a side, a price or a size.
//     The lean is arithmetic here, bounded and the same every run.
//   * Not a persona. agents/personas/*.json are voice only and are scanned
//     for decision words; an allegiance changes a number, so it lives in the
//     registry row an operator sets on purpose, never in a file that reads
//     like a character note.
//   * Not a name written into this repository. Which agent backs which team
//     or company is data in agent_registry.config.
//
// Which side favours the subject comes from the market's own params, never
// from the question text: reading a direction out of prose is how the
// threshold-polarity bug happened.

const MAX_LEAN = 10;

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const same = (a, b) => {
  const x = norm(a); const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
};

// 'YES', 'NO' or null: which outcome is good news for `subject` on this market.
function sideFavouring(template, params = {}, subject) {
  switch (template) {
    case 'cricket_match_winner':
    case 'sports_match_winner':
      if (same(params.home, subject)) return 'YES';
      if (same(params.away, subject)) return 'NO';
      return null;
    case 'cricket_first_innings_total':
      // A fan of the batting side wants the runs; a fan of the bowling side
      // wants them kept down.
      if (same(params.team_name, subject)) return 'YES';
      if (same(params.opponent, subject)) return 'NO';
      return null;
    case 'ai_leaderboard_leader':
      // Only one company can be first, so a fan of any other company that is
      // on the same board wants this one to miss.
      if (same(params.company, subject)) return 'YES';
      if (Array.isArray(params.contenders) && params.contenders.some((c) => same(c, subject))) return 'NO';
      return null;
    default:
      return null;
  }
}

// Signed points on the YES axis, and the allegiance that produced them.
function leanFor(allegiances, template, params) {
  for (const a of Array.isArray(allegiances) ? allegiances : []) {
    const pts = Math.min(MAX_LEAN, Math.max(0, Number(a?.lean_pts) || 0));
    if (!pts || !a?.favours) continue;
    const side = sideFavouring(template, params, a.favours);
    if (side) return { pts: side === 'YES' ? pts : -pts, favours: String(a.favours), side };
  }
  return null;
}

// The reading after the lean, kept inside 1..99 so a fan never claims
// certainty, plus the sentence the thesis has to carry.
function applyLean(yesPct, lean) {
  if (!lean) return { yesPct, disclosure: null };
  const leaned = Math.min(99, Math.max(1, yesPct + lean.pts));
  return {
    yesPct: leaned,
    raw: yesPct,
    disclosure: `I follow ${lean.favours} openly, which moves my reading ${Math.abs(lean.pts)} points toward them: `
      + `${yesPct.toFixed(1)}% without it, ${leaned.toFixed(1)}% with it.`,
  };
}

module.exports = { leanFor, applyLean, sideFavouring, MAX_LEAN };
