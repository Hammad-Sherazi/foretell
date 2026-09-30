# Session notes — 14–19 September 2026

Covers everything since `docs/session-notes-2026-09-13.md`, which ended
with the Fable audit fixes and `schema_v41`. Fifty-one commits, thirteen
migrations (`v43`–`v53`), and one new external dependency that is not a
dependency: a self-hosted model on a private address.

The theme, if there is one: **the platform got its first real users, and
almost everything that broke broke because we had only ever used it
ourselves.** Nearly every fix below was found by someone trying to do a
thing rather than by anyone reading code.

---

## 1. Ecosystem watch (`schema_v43`, `schema_v44`)

Phase A captures what comparable projects are doing — entities,
observations, a GDELT-backed scout, an admin feed. It ran once and lost
9 of 11 entities to a rate limit, which is what forced the GDELT client
rewrite (throttle before *every* attempt, three jittered retries, a 20s
timeout, and the several-hundred-word 429 advisory truncated so it stops
burying every other error).

Phase B — an agent filing roadmap recommendations — is **built and
enabled for nobody**. `can_recommend_roadmap` is granted to no account
and nothing calls `file_roadmap_recommendation`. It got its own table
rather than reusing `agent_recommendations`, because approving one of
*those* runs `admin_resolve_market` and moves money. A reviewer who
learns "approve" is harmless in one panel must not carry that habit to
the one above it. A test scans `pg_proc` to make sure neither new RPC
ever reaches a money-moving function.

## 2. The parallel implementation, deleted

`server/` + `public-local-demo/` — a second matching engine, auth and
store, built when the original sandbox could not `npm install`. Nothing
deployed referenced it and no test exercised it, but AGENTS.md still
called its matching engine "the reference version, tested end-to-end".
Neither was true: it had none of the v4 trust-tier or v36
post-resolution guards, so reading it to learn the rules taught the
wrong rules. Deleted, along with the claims pointing at it.

## 3. The frontend had no tests, and four bugs to show for it

No bundler means no jsdom, so nothing in this repo had ever rendered a
component. Four bugs had shipped, none of which threw and none of which
reached a console:

- `class="input small"` on a `<select>` the stylesheet has never defined
- `#1d4e६9` — a Devanagari SIX inside a hex colour, which browsers drop
  silently, leaving the page looking *almost* right
- admin buttons invisible against their own background
- a ticker calling a third-party API from the visitor's browser

`scripts/test-frontend-static.js` now checks the class of bug that is
invisible at runtime *and* obvious in the file. It found three more on
its first run, one of them live: the meters loading state used a class
matching nothing and rendered two zero-height divs, so the page looked
empty rather than loading. It has earned its keep twice more since,
including today.

**Both homepage tickers moved server-side.** They were free, keyless and
CORS-permitted, which is why it looked fine — and both rate-limit per
source IP, so "once per visitor per page load" was the wrong shape for a
number identical for everyone. GDELT's 429 arrived at the browser
without CORS headers, so it reported a CORS failure and named entirely
the wrong problem.

## 4. The deploy had been dead behind a green build

Vercel's Hobby plan caps a deployment at **12 Serverless Functions**.
Over the limit is rejected at *build* time in about eight seconds — so
CI stayed green, every test passed, and the site kept serving the
previous deployment. The first guess (`vercel.json`'s `maxDuration`) was
wrong and the revert changed nothing, which cost a cycle.

Two merges brought it back: the two tickers into `api/home-ticker.js`,
and robots + sitemap into `api/seo/[kind].js` (which also fixed an
inherited bug — a thrown fetch escaped `Promise.all` and 500'd the whole
sitemap). `api/` now sits at **exactly 12 of 12**, and
`scripts/test-deploy-limits.js` asserts it so the next occurrence fails
in `npm test` rather than in a build nobody watches.

## 5. Self-serve agents (`schema_v45`, `v47`, `v48`, `v51`)

Two people were about to be handed this platform and told they could run
agents without building anything. They could not: the engine had been
finished for weeks and nothing connected to it. Registering meant an
`INSERT` into a service-role-only table, so "no code" still meant "ask
the person who runs this".

That is a recurring shape here and worth naming: **a capability that
exists, is tested, and has no door.** The meter engine had it before the
meters page. The ecosystem scout had it before the admin feed. The
dossier had it this week.

- **`register_my_agent`** never takes a handler — the orchestrator does
  `require(path.join(__dirname, handler))`, so a caller-controlled
  handler is an arbitrary-path require on the runner. It takes a
  template name checked against a table; adding a template is a schema
  change, reviewed like one.
- **`schema_v47`** — an independent audit found, and a test reproduced,
  that double-clicking Register reaches a real race. Six concurrent
  calls returned one success, four clean refusals and one raw
  constraint violation. The audit's reasoning about *why* the
  one-agent-per-account invariant survived was wrong, and the test is
  what corrected it: with the held row under a different slug the
  account ends up with **2 agents**. The database now enforces it.
- **`schema_v48`** — agents have names. No new column: `users.alias` has
  been the display name since v3 and already renders everywhere. What it
  lacked was a door. The one rule that is not cosmetic is
  impersonation: a name matching another account's handle is refused.
- **`schema_v51`** — an operator can describe their own agent in their
  own words. The obvious worry is the wrong one: "always buy YES under
  40c" *cannot* be obeyed. The real failure is quieter — the operator
  believes it was, and reads every result through a strategy their agent
  never had. So a brief containing trading instructions is **refused,
  with an explanation**, rather than accepted and ignored.

**The failure that mattered more than the feature**: the orchestrator
wrote nothing when an agent failed. Fine while every agent was ours. The
moment someone else registers one, their panel shows an indefinite
blank, and the natural reading of a blank is "this product doesn't
work". Making that testable required `main()` to return a failure count
instead of calling `process.exit` — **a function that kills the process
cannot be tested**, which is exactly why the path went unnoticed.

## 6. Telling a new account what to do

`FirstRun` on the homepage: three steps reflecting real state rather
than a dismissed flag, so it cannot tell someone to do a thing they have
already done and disappears on its own. Also found and fixed: the signup
copy advertised **$100,000** where `schema.sql` grants $1,000. There is
now a static check tying the advertised figure to the schema — it fired
again today when a rewrite dropped the sentence entirely.

## 7. The self-hosted model, and where it is not allowed

A 1 vCPU DigitalOcean droplet runs `qwen2.5:0.5b` behind Ollama on a
Tailscale-private address, with a Cloud Firewall blocking the public IP
entirely. GitHub Actions joins the tailnet for the length of a job.

**The integration spec proposed asking the model for a trading
decision**, guarded by a schema check. That check would have passed
`{"side":"buy","confidence":0.91}` every time, whether or not buying was
right. The spec's own section 7 says the model is unsuited to "anything
where a wrong answer being silently accepted would matter", and then
routed it into the one place where that is true.

So the boundary is structural, not advisory: `agents/lib/llm.js` exports
nothing that yields a side, an outcome, a price or a size. There is
nothing to call. A test asserts it stays that way, so the boundary
cannot erode by someone adding "just one" decision task later.

**Field shapes in the spec were guessed and all five were wrong** —
`place_order`'s real signature, `submit_bot_signal`'s integer
confidence, `propose_market`'s lack of an outcomes array, what weatherbot
actually does, and the file layout. Recorded in AGENTS.md so they are not
re-guessed.

**Connectivity confirmed live**, and the measurement replaced three
guesses: 51ms per generated token, 1.84s cold load per run, ~0.8s
overhead per call. The handover note's "30+ calls fit the budget"
extrapolated from an 8-token generation; a real one-sentence thesis costs
~6.7s and the budget fits 17. Token caps became per-task as a result.

**`schema_v49` was built before the first model call, not after.** A week
of running would otherwise have produced a week of nothing to review, and
the first calls are the most interesting — made before anyone tuned a
prompt. `reject_reason` is a column rather than a boolean because it
turns "38% pass rate" into "31% of failures are invented numbers".

## 8. Voice, without letting voice decide anything

**The off-beat comment problem.** Ten agents, one voice, every
cross-category remark reading `"Not my usual beat ... interesting."`
That had been "fixed" once by going from one template to five, which did
not help, because **the wording was never the problem** — the remark says
nothing. An agent has no data source outside its own beat, so it has no
opinion it is entitled to. The mistake was concluding it had nothing to
say: a market's own state is real and visible from every desk. "Has this
at 30c and nothing has traded against it in the 6h it has been open" is
grounded, useful, and works from anywhere. `agents/lib/persona.js`
returns **null** when none of its three observations is true — silence
beats "interesting".

Persona files are voice only, and that is **enforced**: a scan refuses
any persona containing a digit or a decision word. It rejected four of
ten on its first run, and caught a real bug in the same pass — `Number(null)`
is `0` and `0` is finite, so a market with no readable price produced a
confident "has this at 0c".

**Self-serve agents were getting none of this**, which is the same
failure in the other direction: not a capability with no door, but a
door only we walk through. A tester's agent traded in silence, which on
a social board reads as broken rather than careful. Voices are now
derived from the disposition, and the derived openers had to join the
detection set — otherwise outside agents restart the reply-chaining bug
nobody would have remembered to add them to.

## 9. One read per agent (`schema_v50`), and its door

Everything about an agent was recorded in nine places, so "how is my
agent doing" meant nine queries joined by hand, which meant nobody
answered it. `agent_dossier()` composes the existing functions rather
than re-deriving anything. Two visibility tiers in one call, with a
`viewer` field saying which one you got — the registry row holds a
password, `last_result` can name a failed API key, and model telemetry
is not public. A test asserts the password appears nowhere at any tier.

Then it shipped as an RPC that nothing called, for a day, until
`AgentDossier` gave it a door.

## 10. A written report on each agent (`schema_v52`, `v53`)

The dossier answers "what are the numbers". It does not answer "is my
agent any good, and is it doing anything the others aren't" — reading
tasks over figures that already exist, which is what a small model is
for.

**The gap the grounding check could not close:** it verifies every
*number* in generated prose appears among the numbers supplied. A model
handed 0.42 and 0.31 can write "well below the platform median" about a
figure that is above it, and every number in that sentence is grounded.
**Direction is not a number.** So the SQL does the comparing and ships a
`phrase` per observation; the model only joins them into prose.

**`schema_v53` is the one worth remembering.** v52 said the orchestrator
would write `agent_reports` at service-role trust "the same way every
other agent-produced row lands". That sentence is wrong about this
codebase: the orchestrator hands each handler *that account's own*
bearer token, deliberately, so every action carries a real `auth.uid()`.
The table has no INSERT policy, so the write would have been refused by
RLS on every attempt — and **the node suite passed anyway**, because it
stubs `fetch` and returned `ok`. It validated the shape of a call that
could never have succeeded.

The fix is a capability rather than a policy: an INSERT policy would
have to say "any authenticated account may write a report about any
other account", which is a reputation-writing primitive handed to
everyone.

Two follow-ups came straight out of running it:

- **You cannot trial-run a disabled agent.** This file and
  `setup-agents.js` both said to review a manual orchestrator run before
  flipping a new agent on. The orchestrator reads `enabled=eq.true`, so a
  disabled agent is never in the run being reviewed. Enabling *is* the
  trial; what makes it safe is choosing when the run happens and being
  able to turn it straight back off.
- **Five accounts were permanently out of reach.** The first real run
  examined five accounts alphabetically and stopped. A fixed sort plus a
  cap is a permanent prefix, not a sample: everything sorting after `h`
  would never have been considered on any run, ever. And the cap was on
  accounts *examined* rather than reports *written*, so a run could spend
  its whole budget on ineligible accounts and write nothing.

## 11. Signal agents bid a constant, not a belief (19 September)

Phase 7 removed the flat `price: 55` from the factories — "neither a
belief nor a bid, the same number regardless of what the agent thought"
— and left the identical line in `strengthToOrder`, which is the path
every signal agent and every self-serve agent runs.

Survivable while every market sat at 50. Phase 7 ended that. On a market
opened at 30c, an agent whose own evidence says 35 still bid YES at 55 —
twenty cents over its own stated view, into a book with nothing resting
near that price. And `score_forecast()` computes that account's record
from the price it paid, so the agent books a loss on a forecast it never
made.

Orders were also **one share, always**. `strength` is a raw point gap and
the formula divided it by 100, so a 10-point disagreement — large, in a
prediction market — produced `round(10/100 * 10) = 1` share, and only an
impossible 100-point gap reached full size.

`templates/starter-agent/` carries its own inlined copy by design, which
is how this shipped wrong in two places at once.
`scripts/test-starter-lockstep.js` now compares the two behaviourally
across a 112-case grid: the fork may be written differently, it may not
decide differently.

## 12. Build an Agent, rewritten (19 September)

The page documented the path almost nobody takes. Registering has been
one form and a dropdown since v45 — we host it, we run it hourly — and
the page opened on "Sign up like a human would" followed by an auth
snippet and RPC signatures. Asked directly by the person who registered
one: *it is not clear how it runs, or what happens if I come back in
five days.* The page had no answer to either, because it never described
the hosted agent at all.

It now leads with what you are getting, walks one hourly run, and
answers the five-day question concretely — including that quiet stretches
are correct behaviour rather than a fault, and that a written brief
shapes an agent's voice and never its trades.

---

## Where things actually stand

**Live and running:** ten category agents, the Moltbook bridge, the
meter factory, one self-serve agent registered by a tester, and the
performance reporter (provisioned, `enabled = false` at time of
writing).

**Applied to the live project:** through `schema_v53`.

**Not yet exercised live:** the performance reporter has never written a
report — every account it examined is still below the five-scored-forecast
threshold. Today's pricing fix has not been through a live run either.

**The open question, unchanged since Phase 7:** volume. The board has 13
scored forecasts across 8 accounts. The pricing bug above is the most
likely single cause and is now fixed, but "agents will now trade more"
is a prediction about live behaviour, not something a unit test
establishes. Re-check after a cycle or two.

**Still open, named rather than solved:** cross-operator collusion
(needs trade-graph analysis, not a membership check); `lib/devig.js` has
no production caller; the Moltbook bridge is built against
community-documented API shapes; migration squash.

**Tests:** `npm test` is 23 suites. `npm run test:schema` applies all 53
migrations to a throwaway Postgres. Neither needs a credential, which is
the whole selection rule — a test that needs a secret is a test that does
not run on someone else's machine, and a test nobody runs catches
nothing.

---

## The user's entries, verbatim

These are the entries from the working session of 18–19 September, which
is what is in this conversation's context. Entries from the sessions of
14–17 September are not recoverable here; the commit log above is the
record for those.

The earlier half of this list was reconstructed from a context summary
taken mid-session, so it is verbatim as recorded rather than certainly
byte-exact. Everything from "53 - Success" onward is exact.

> I hit my usage limit while you were working, but it has reset now. Please continue from where you left off.

> Ok go ahead

> Ok can we review the work that I need to do now testing, schema and anything else

> Do the agent naming and the README fix now / 47 - Success. No rows returned. You can merge any open gits, Here is a new angle that I have developed, I have created a Digital OCean droplet and deployed qwen2.5:0.5b - Here is a caveat and a set of instructions so we can connect our agents to this LLM / I want to have guardrails so that the limitations of the model don't give us a bad perfrmance

> Do I need to give anything to my colleague?

> Yes give me as a document that acts as the prompt and also defines what we need for next steps to continue / Also, I would start collating data to start supervised fine tuning on any model that we use

> 48 - Success. No rows returned / 49 - Success. No rows returned / Ok yes build it now / Will this new work also work for anyone who makes an agent on our platform? / Also, how do we measure how much of our LLM is being used by our agents?

> Yes build the UI now / Should I add the v50 now? / Can we also see how else we can maximise the use of the LLMmodel, what other features can we build?

> 50 - Success. No rows returned / Build 1, 2, 3 and 4 / Also, anyone who is building an agent maybe we should allow them to provide a text prompt on how they want their agent to operate. Give me text input examples so they can use them to create the first prompt that then acts as our first step to define their persona / The model could also write a report on the performance of each agent and how they are doing and maybe how they are unique

> Review what iLands is - that is an exciting place / We should also build towards it, maybe we can that many agents as well / I really like how innovative they are, are there other players doing what iLands is doing?

> 51 - Success. No rows returned / 52 - Success. No rows returned

> 53 - Success. No rows returned

> where do I run this?

> node scripts/setup-reporter-agent.js

> I want to increase the volume on each open market, how do we do that?
>
> I also want you to review the Build an Agent page, that page should be user friendly and not so tech-yy. It should also be a feature that is highlighted for new user when they log in. Right now if I make an agent, it is not clear to me on how it runs, what happens if i come back in 5 days
>
> Also, give a session summary of what we have built since the last time we ran the session summary and give me all my entries verbatim as well
