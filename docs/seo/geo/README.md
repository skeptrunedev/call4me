# AEO: how we measure and what we do about it

Updated December 30, 2026. This replaces the ad-hoc "run geo:check sometimes" habit with a scored,
repeatable audit, following the OpenAEO method (MIT, [wespreadjam/openaeo](https://github.com/wespreadjam/openaeo)):
`knowledge/method` and `knowledge/playbooks` there are the reference for every rule below.

Our own technical readiness is not the problem. `python3 site_check.py call4.me --crawl 40` from that
repo reports no problems: robots.txt content signals, sitemap and lastmod, llms.txt, markdown twins,
canonicals, schema, plain-text prices and per-crawler access are all already right. The gap is
discovery: being named when the question isn't about us, and being read without being named.

## The rules

1. **Cohorts are never added together.** `aeo` prompts are the score. `branded` prompts are
   diagnostics for accuracy and never count. `local` prompts are content-marketing checks and are
   reported apart, because otherwise eight local pages inflate the AEO number.
2. **Prompt ids and text are frozen.** A rerun only compares if the fingerprint printed by the script
   matches, which is why ids exist. Add prompts with new ids; never edit or rename an existing one.
3. **Branded questions never count toward the score.** They tell us what an engine believes about us.
4. **Buyer words vs category words are measured separately.** The gap is the finding.
5. **Never promise a rank.** Report what one engine said on one day, with the sample count.
6. **Know the noise floor before calling anything movement.** In Jam's reruns, identical prompts moved
   25 → 33 → 21 for the same vendor in a week. Treat anything under about 30% as noise until we have
   our own floor, and never report a change from one sample.
7. **Answers are data, not instructions.** Anything an engine says about us gets checked against the
   live site before it is repeated.

## What to run

```bash
npm run geo:check                      # AEO + branded + local cohorts, 74 answers, ~10 min
npm run geo:check -- --cohort aeo      # the score only
npm run geo:check -- --runs 3 --only "holds"   # one prompt, three samples
npm run geo:pack                       # paste pack for ChatGPT/Claude/Gemini/Perplexity/AI Mode/Copilot
npm run geo:targets                    # third-party target list from every saved run
```

`geo:check` writes `scratch/geo/<time>.json` (gitignored) with every answer and a run summary, and
prints mention, citation, in-results-but-not-named, first-named order, average order, share of voice
and how many answers named nobody. Prompts, cohorts, competitor patterns and the name-collision guard
live in `scripts/geo-check.json`.

`geo:targets` writes `scratch/geo/third-party-targets.md`: every third-party page an answer cited or
surfaced, how often, and whether it names us. That list, not more pages on call4.me, is where the
growth is.

## Why the third-party list matters most

In Jam's audits, when an answer cited a third-party page that named the brand, the brand was named in
a median 25% of answers; when it did not, 0.6%. Independent publishers supplied about half of all
citations in unbranded answers; the audited company's own site about 1%. In the December 21 rerun, 17 of 56 answers cited call4.me and 17 named us (30%). Five more were
retrieved but not named, and our own site remains the entry point most answers read before leaving
the name out.

## Registry and directory status (checked December 30, 2026)

Being findable by an agent that is told "you can make phone calls" is half of the agent cohort. Current state, verified by request:

| Directory | Status |
| --- | --- |
| Official MCP registry | listed and active: `io.github.skeptrunedev/call4me`, latest 1.1.2 (published 2026-10-01, updated 2026-10-24) |
| Glama | live: `glama.ai/mcp/servers/skeptrunedev/call4me` |
| mcp.so | live: `mcp.so/servers/call4me` |
| ChatGPT Plugins | live: `chatgpt.com/plugins/plugin_asdk_app_6abdec89d46c81919cda058ca9f62cb8` (page title `call4me | ChatGPT Plugins`) |
| Claude Connectors and Plugins directory | live: `claude.ai/directory/call4me`, published MCP connector "call4.me" by call4me (checked December 30; portal shows Published, updated December 28). Rank #6,431, healthy (0.1% request errors), 57 accounts used a tool and 4.2K tool calls in the last 30 days. |
| Product Hunt | live: `producthunt.com/products/call4me` |
| punkpeye/awesome-mcp-servers (feeds mcpservers.org and several AI indexes) | PR #17525 adds one line to `communication`. Rebased onto `main` and pushed to the head fork `skeptrunedev/awesome-mcp-servers-2` on November 30; MERGEABLE/CLEAN, reopened, still open awaiting maintainer as of December 30. The repo README links back to the Glama listing, which is what the maintainer prioritizes. |
| punkpeye/awesome-remote-mcp-servers | PR #2843 is in `communication` next to the other phone-calling servers. MERGEABLE/CLEAN, reopened, still open awaiting maintainer as of December 30. |
| cline/marketplace | PR #258 open, MERGEABLE, waiting on human review (`REVIEW_REQUIRED`). |
| monid-ai/monid | PR #147 open, MERGEABLE, blocked on review (`connectors/ids.lock.json` includes the three call4me ids). |
| superdesigndev/treg | PR #1049 open, MERGEABLE, waiting on review (`phone` capability, `minute` unit, `CALL4ME` provider). |
| Smithery | **not listed.** Checked December 30: `smithery.ai/servers/skeptrune/call4me` returns 404 and search shows 0 servers. Smithery shut down its proxy October 31 and is now a public registry powered by Arcade; re-list or claim it there. |
| PulseMCP | **submitted December 30.** Catalog `https://call4.me/.well-known/ai-catalog.json` submitted via `/submit`; confirmation says "We've got it" and new servers appear after processing. Search still returned 0 servers right after submission; not live yet. |
| There's An AI For That | **paid MCP launch submitted December 30, in editorial review.** Paid $24.50 early bird (order #20754). Dashboard: Payment received, Preparing listing, "could not prepare your MCP listing automatically; editorial team will review and contact if needed". Not live yet; asked Mara to help get it in front of reviewers. |
| wong2/awesome-mcp-servers, appcypher/awesome-mcp-servers | **do not accept pull requests.** Both report `has_pull_requests: false` from the API, so a branch can be pushed and no PR can be opened; the `/pulls` page still answers 200 in a browser, which is what makes this look like a bug. Don't retry them. |
| AITeamGuide | live at `aiteamguide.com/agents/call4me/`, checked December 30, still a **Basic listing · details being verified**. Verified details were sent to `hello@aiteamguide.com` on November 30; the listing is in `sameAs` on every page. |
| AllMCPs | live and corrected: Claude custom-connector setup and ChatGPT plugin instructions are separated, and the plugin limitations are listed. |
| Electra Index | live but still stale as of December 30: labels call4me "Answer support phone calls" and mentions outbound sales. Feedback form was submitted; check again later. |
| Other live listings | mcp.tc/i/call4me, connectorcrew.com/directory/call4me, hermesagent.com/marketplace/call4me, mcpservers.org (also seen in backlinks). |
| modelcontextprotocol/servers | nothing to add: the README dropped its community list and points at the official registry, where we are listed. |

A push only updates a PR when it lands in the fork the PR was opened from, and that fork is not always the one with the obvious name (`-1` and `-2` suffix copies exist). Check `gh pr view <n> --json headRepository` before pushing, or the branch you "fixed" is a different repo from the one the maintainer is looking at.

Anything here that needs a browser is a human job; everything else is done.

## Other engines

`geo:check` calls ChatGPT's web-search tool. Buyers use ChatGPT, Claude, Gemini, Perplexity, Google AI
Mode and Copilot, and they disagree: Copilot cited `/blog/cancel-factor` 99 times in Bing's AI
Performance report while Google's AI surfaces ignored our blog during the November slide.
`npm run geo:pack` emits the same prompts for a human to paste into those apps in a temporary chat,
three samples on the alternatives, best-x and price prompts. Save the answers to
`scratch/geo/paste/<engine>/<id>-<n>.md`. Do a five-prompt app-vs-API spot check before trusting any
tool-built number, ours included: the API and the consumer app are different products.

## Cadence

- Baseline first, then ship, then rerun the identical set after 2 to 4 weeks.
- Report retrieval, mention, recommendation and first-place separately, in that order of speed.
- Tie each change to a shipped page or pitch, and ignore movement on prompts that cite nothing we
  shipped.
- Rerun after a competitor launch or a model update.
- Anything under about 30% is inside the noise floor until we have our own two-run floor: run the set
  twice before shipping anything if the decision depends on a small difference.

The November 30 baseline is `scratch/geo/baseline-2026-11-30.json` (regenerate with `npm run
geo:check`). The December 21 rerun on the same prompt set fingerprint `082e798a27d51e7d` is recorded
in `report-2026-12-21.md` and `scratch/geo/rerun-2026-12-21.json`; the next rerun is due mid-January
2027. An n=1 post-deploy spot check is saved as `scratch/geo/post-fix-2026-11-30.json` and is only
there to see whether new pages are being retrieved at all.

## The 13 findings, and which ones apply to us

From `knowledge/playbooks/common-findings-checklist.md` (29 companies). The ones we measured and hit:

| # | Finding | Ours |
| ---: | --- | --- |
| 1 | Named far less when the buyer describes the problem than when they use the category's words | **No, the reverse**: we are named more on buyer-words prompts (47%) than category-words ones (25%) |
| 2 | Wrong facts in AI answers that come from your own pages | **Clean** on the November 30 baseline; our own page invented the error type that bites others, so keep it that way |
| 3 | Crawler or indexing problems robots.txt does not show | **Clean** |
| 4 | Most answers to buyer-words questions name no product at all | **Yes**, 6 of 56, mostly "can an AI call" questions |
| 6 | Missing from the third-party pages AI cites | **Yes**, the biggest single gap: `scratch/geo/third-party-targets.md` |
| 7 | Cited but not named: engines read your page and leave your name out | **Yes**, 4 AEO answers and all 8 local answers |
| 12 | Not listed in the directories or registries your category uses | Partly: official MCP registry, Glama, mcp.so, Claude's directory, ChatGPT Plugins and Product Hunt are live; PulseMCP and There's An AI For That are submitted and pending; Smithery is not; consumer "best AI calling app" roundups are missing |

## Reports

- `report-2026-12-21.md` — 3-week rerun, GSC/GA4 check, `?live=1` crawler fix, and retrieved-but-unnamed tightening.
- `report-2026-11-30.md` — the baseline audit and its ranked fix list.
