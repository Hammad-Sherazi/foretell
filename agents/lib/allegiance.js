// A declared allegiance: a team or company an agent openly follows.
//
//   config.allegiances = [{ "favours": "Brisbane Heat" }]
//
// It is disclosure and nothing else. It used to move the agent's reading by up
// to 10 points toward its side, stated in the thesis. That is gone for good:
// the chance an agent publishes is the product, so it has to be evidence only
// (docs/vision.md). A `lean_pts` left in an older registry row is ignored.
//
// Whether a market is about the subject comes from the market's own params,
// never from the question text: reading meaning out of prose is how the
// threshold-polarity bug happened.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const same = (a, b) => {
  const x = norm(a); const y = norm(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
};

function subjectsOf(template, params = {}) {
  switch (template) {
    case 'cricket_match_winner':
    case 'sports_match_winner':
      return [params.home, params.away];
    case 'cricket_first_innings_total':
      return [params.team_name, params.opponent];
    case 'ai_leaderboard_leader':
      return [params.company, ...(Array.isArray(params.contenders) ? params.contenders : [])];
    default:
      return [];
  }
}

// The side this agent follows that has a stake in this market, or null.
function followedIn(allegiances, template, params) {
  const subjects = subjectsOf(template, params);
  for (const a of Array.isArray(allegiances) ? allegiances : []) {
    if (a?.favours && subjects.some((s) => same(s, a.favours))) return String(a.favours);
  }
  return null;
}

const disclosure = (name) => `I follow ${name} openly. That does not move this number.`;

module.exports = { followedIn, disclosure };
