# Agent instructions for call4me

## Database

Never run ad-hoc analytics, multi-table joins, full-table scans or repeated reporting queries against the live remote D1 database (`--remote`). D1 runs one query at a time per database, so a heavy read holds every live call's queries behind it. Never run `wrangler d1 export --remote` either: an export blocks all other database requests until it finishes. Take a snapshot instead with `npm run d1:snapshot` (add `-- --table calls --table accounts` for just the tables you need). It copies each table in small pages that each cost the database milliseconds, so live traffic runs between them, and writes a local SQLite file to query as much as you like. A full copy takes about five minutes. Delete the file when done: it holds customer data. See `README.md` ("Querying production data (D1)").

## Outreach

Every call4me outreach message (press, creators, researchers, partners, link swaps, directories, accessibility offices) pitches Nick's credibility and the project's, not just the product. Just before the "nick" sign-off, include these lines verbatim. Don't refresh the numbers from other sources unless Nick provides new ones:

- "i'm nicholas khami, a y combinator founder. i've raised $3.5M in venture capital personally and was head of engineering at a series b a16z startup. i have 10k followers on linkedin and 21k on x, with over 75M impressions in the past 6 months. i am also a multiple-time hacker news front page writer."
- "here's our launch post, which got nearly 200k impressions and over 2k engagements: https://x.com/skeptrune/status/2105320262938009690"

Other outreach rules:

- Send from me@skeptrune.com or me@call4.me through Fastmail only, never Gmail (`npm run outreach -- email` / `email-reply`).
- Log every send and reply in the outreach tracker (`npm run outreach`).
- Lowercase casual voice, no em dashes, signed "nick".
- Only state numbers Nick gave or that our published posts and data support.

## Content

**New `/blog` posts need Nick's go.** Every blog tier lost most of its Google impressions by November 1, 2026 (sliding from a 719 a day peak on October 26), cause unknown, while root pages held and Bing rose. It is Google-specific. Nick lifted the pause on November 25, 2026 for holiday shopping case studies built from anonymized customer calls (stock checks, holds, launch-day hunts, holiday food orders, orders and deliveries), and the same day for five more built the same way (winter tire prices, out-the-door car prices, hotel early check-in and late checkout, Frontier refunds, rental car extensions). The two price posts are his named exceptions to the cost-post rule below, not a lifting of it. On November 27, 2026 he gave his go for eight winter posts built from our own research and calls: six town rankings of snow removal and firewood sellers (Truckee, Wellesley, Wayzata and Orono), which include each business's prices, plus how much a cord of firewood costs and face cord vs full cord. The prices in those rankings and the cord-price post are also his named exceptions. Other new posts still wait for his go. Keep placing recorded calls and add the results to `/companies` and `/hold-times`. Don't delete, noindex or rewrite posts until the drop is diagnosed.

Write for the questions where call4me is the answer, not where someone else is the authority:

- We win "an AI that does X for me": a root task page in `src/content/tasks.ts`, using the words people search, backed by real calls. In the November 5 geo check ChatGPT cited an exact-match task page every time it retrieved one, and never cited a blog post. That is ChatGPT only: Bing's AI Performance report shows Copilot citing `/blog/cancel-factor` 99 times, so check each engine before generalizing.
- We mostly lose questions about another company or product. Their own site or docs win "what is Progressive's number" and "can ChatGPT make a call". ChatGPT searches `site:help.openai.com` and GitHub for those, so reach them through listings, not new pages.
- Measure with `npm run geo:check` (see `docs/seo/geo/README.md` for the cohorts, the noise floor and the cadence) and `npm run seo:conversions`, which splits signups by connected AI app and lists how-you-found-us answers. It reads a snapshot, never the live database: take one first with `npm run d1:snapshot -- --table accounts --table calls --table topups --table oauthConsent --table oauthClient`. The run reports mention, citation, first-named order and share of voice per cohort; branded prompts are diagnostics and never count, and local prompts are reported apart so they can't inflate the AEO number. Prompt ids and text in `scripts/geo-check.json` are frozen — add new ids, never edit an existing prompt. `npm run geo:pack` writes the paste pack for the engines the API can't see. `npm run geo:targets` builds the third-party pitch list from saved runs, which is where most of the discovery win is.
- Don't start new cost posts ("how much does X cost"). "Cancel X" posts rank badly on Google (50 to 70) but earned the Copilot citations above, with no signups traced to them yet, so weigh that before writing more.
