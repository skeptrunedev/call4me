# call4me business case studies (2026-12-30)

These six pages are published from `src/content/blog/` with anonymized audio in `public/static/examples/`.

## Verified paying users by pattern

Actual spend is the sum of Stripe-paid topups from the production D1 snapshot at 2026-12-30. Bonus credits and unpaid signup credits are not counted. Call counts are all-time unless noted.

| Pattern | Paying users (paid topups) |
| --- | --- |
| Field marketing and executive dinner programs | CharacterQuilt / Bhairav Mehta $770 (851 calls, 502 venue calls in last 30 days), M Rubin $220, Cherif Habib $185, Prodan Statev $110, Andrey ai Borisov $20 |
| Insurance agency back office | Soma Insurance / Lavish Saluja $600 (448 calls), Pranav Goyal at Soma $10, Lucas Croxdale $10 (buyer quoting five commercial brokers) |
| Freight, logistics, and carrier follow up | Morph / ops@morphllm.com $321.83 (399 calls), Sun Young Hwang $10 (59 calls, 53 on one delayed bag), Apiluguin / Alex $50, James Fan $30, Jett Archuleta $30, 90fpsguy $20, Laikrodiz / Murat Prokopov $10 |
| Vendor and supplier sourcing | Morph $321.83, CharacterQuilt $770, Soma $600, Y. Shrestha $70 (107 calls), Zack Radisic $35, Grant McClure $20, Lucas Croxdale $10, João Salles Leite $20, Rashid $10 |
| Outbound sales and appointment setting | RankSurge / Tom Wang $130 (374 calls, 315 outreach calls), MJ Cargo Trailers $35, Rodrigo de Souza $75, Elijah Greene $75, Kamran Rahman $20, Alberto Garra $10 |
| Business admin and compliance | Lucas Croxdale $10, Matt Wu $10, Dawson Russell $20, Masa Nohara $20, Isaac Klein $10, Alek Matthiessen $50, Soma $600 |
| Small landlord lease changes | Richard DuMelle $10 (23 calls, 7 to The Real Estate Company over two days) |
| Small landlord late commercial rent | Antoine Bourget $10 (7 calls, including one to the commercial tenant in French) |
| COBRA and benefits admin | Riley Edmunds $100 (71 calls, including Justworks benefits tickets), Jacob Hall $20, Simon Thomas $30 |
| Executive assistant and chief of staff | Acacio Costa de Lima $260 (341 calls), Prodan Statev $110 (225 calls), Claudia Garra $250, Admin Agent for Jainil Sutaria $70, Marisa Poster $40 |
| Local stock and price checks | M Rubin $220 (448 calls), Jesse Underhill $95 (70 PS5 stock calls in the last 30 days), Billy Wall $25, Ted Fang $20, Kyle Ryan $20, Tim van der Gouwe $20 |
| Legal, court and government procedures | Claudia Garra $250, Yan Ohayon $30, Jett Archuleta $30, Stephanie Heyens $30, James Gaither $50, Richard DuMelle $10 |

High-activity accounts excluded from the paying case study set because they had no Stripe-paid topup at snapshot time: Visionaire Productions, nn ee, Daniel Perel at Les Immeubles Salomon, Martin Seoane / My Agenda, Qassim Altamimi, and Kart'l.

## Published pages

1. `/blog/characterquilt-executive-dinner-venues`: field marketing and private dining venue sourcing. Paid $770. Call `call_apew3fflpgvc0u2p`, ENZO Steakhouse, 59.98 seconds, 2 mutes.
2. `/blog/soma-insurance-agency-back-office-calls`: commercial insurance brokerage back office. Paid $600. Call `call_lwbh4wq26z49o04d`, policyholder payment follow up, 154.2 seconds, 4 mutes.
3. `/blog/morph-freight-procurement-calls`: freight, carrier traces, equipment sourcing, and live handoff. Paid $321.83. Call `call_9l1glctclk5vf1lx`, World Cord Sets stock check, 277.54 seconds, 5 mutes.
4. `/blog/acacio-executive-assistant-calls`: executive assistant and chief of staff calls. Paid $260. Call `call_0ygokbacc96ggqmg`, Greenway service reschedule, 235.42 seconds, 4 mutes.
5. `/blog/rodrigo-photo-shoot-coordination`: restaurant menu photo shoot scheduling and follow up. Paid $75. Call `call_4a9kg3dybf7em1hj`, Jericho Sandwich Cafe shoot confirmation, 84.6 seconds, 1 mute.
6. `/blog/richard-dumelle-lease-amendment-calls`: small landlord lease amendment. Paid $10. Call `call_uqdevl7ftxgekxt4`, Real Estate Company lease amendment confirmation, 85.1 seconds, 6 mutes.

Patterns that already have live content or need a policy decision before drafting a page:

- COBRA and benefits admin: the live post `src/content/blog/justworks-customer-service.md` already covers Riley Edmunds's Justworks COBRA call. Riley is a paying customer at $100.
- Local stock and price checks: `src/content/blog/call-a-store-to-check-stock.md`, `src/content/blog/ps5-in-stock-near-me.md`, and the `/check-store-stock` page already cover the workflow. Paid users include M Rubin at $220 and Jesse Underhill at $95.
- Outbound sales and appointment setting: RankSurge (Tom Wang) paid $130 and has 315 outreach calls, Kamran Rahman paid $20 with 34 discovery-call briefs, and MJ Cargo Trailers paid $35. Review the public `/rules` copy before publishing a cold-call case study, since the rules currently say no telemarketing or sales calls.
- Small landlord late commercial rent: Antoine Bourget paid $10 and placed one French call to a commercial tenant about a $2,010 balance; the tenant offered a partial schedule. Richard DuMelle's lease amendment page covers the adjacent landlord workflow in more detail.

## Existing content overlap (checked 2026-12-30)

None of the six slugs overlapped an existing live page before this batch. Several topics do overlap with existing posts and should link to them rather than repeat generic guidance.

| Draft or pattern | Existing live content | Overlap and recommendation |
| --- | --- | --- |
| CharacterQuilt executive dinner venues | `/blog/agent-web-research-phone-calls-sf-private-dining`, `/blog/private-dining-room-cost`, `/blog/capital-grille-wall-street-private-dining`, `/blog/lai-wah-heen-private-dining`, `/blog/m-hansik-durham-private-dining`, `/blog/palmeri-brentwood-private-dining`, `/blog/sassafraz-private-dining`, `/blog/zessan-otemachi-private-room`, `/get-quotes` | There is already a private dining cluster, including a 5 venue company dinner quote round in `private-dining-room-cost`. Keep CharacterQuilt as the named field marketing/executive dinner case study and link to that cluster instead of writing another generic private dining guide. |
| Soma Insurance agency back office | `/blog/justworks-customer-service`, `/blog/ohio-workers-compensation-insurance`, `/blog/wyoming-registered-agent-consent-form` | No agency or brokerage back office case study. COBRA benefits (Riley Edmunds) and business insurance paperwork already have posts. Keep Soma as the named brokerage workflow page and link to the existing business paperwork posts. |
| Morph freight and procurement | `/blog/amazon-seller-distributor-calls`, `/blog/meta-muse-supplier-quotes`, `/blog/fix-an-order-or-delivery-by-phone`, `/blog/ai-phone-tree-navigation`, `/get-quotes` | Supplier, distributor, freight forwarder and order/delivery workflows already have coverage. `meta-muse-supplier-quotes` is a draft brief with no completed calls, and `amazon-seller-distributor-calls` is a setup guide. Morph is the first named completed business operations case study with real call outcomes. |
| Acacio executive assistant | `/blog/ai-personal-assistant-appointment-booking`, `/ai-call-assistant`, `/blog/book-haircut-appointment`, `/blog/reschedule-doctor-appointment` | Appointment booking and personal assistant pages exist, but no named high volume executive assistant case study. Keep Acacio as a case study and link back to the appointment booking guide. |
| Rodrigo food photographer shoots | None found | No existing page on menu photo shoot scheduling, DoorDash or Uber Eats photo visits, or restaurant access and dish readiness calls. |
| Richard DuMelle lease amendment | None found | No existing lease amendment or small landlord phone call page. Business paperwork posts exist for Wyoming registered agent and Ohio workers comp, which are adjacent but different. |
| COBRA and benefits admin | `/blog/justworks-customer-service` | Already live and built from Riley Edmunds's Justworks COBRA call. Do not draft a duplicate COBRA page; link from any future people ops or benefits page. |
| Local stock and price checks | `/check-store-stock`, `/blog/call-a-store-to-check-stock`, `/blog/ps5-in-stock-near-me`, `/blog/pokemon-30th-anniversary-cards-in-stock`, `/blog/iphone-duo-in-stock`, `/blog/needoh-in-stock`, `/blog/ask-a-store-to-hold-an-item`, `/blog/check-store-stock-in-japan` | Already heavily covered. Use new stock cases as examples or updates, not a new generic page. |
| Existing named customer stories | `/blog/customer-story-rick-dinner-reservation`, `/blog/customer-story-flight-credit`, `/blog/customer-story-dental-appointments`, `/blog/customer-story-joe-dress-shoes` | All four existing named stories are consumer errands. None are business operations case studies. |
| Outbound sales and appointment setting | No dedicated live post found | RankSurge, Kamran Rahman and MJ Cargo Trailers have paid outreach usage, but the public rules page currently says no telemarketing or sales calls. Decide on the policy before publishing. |

## Audio review

Each public MP3 preserves the complete source timeline at normal speed, uses mono MP3 at 96 kbps, loudness normalization at -16 LUFS, true peak limit at -1.5 dB, and stripped metadata. The recording review CLI fetched the exact provider WAV, ran two independent source transcriptions, applied manual mute spans, exported the MP3, verified decoded duration and mute interiors, and ran two fresh export transcriptions. No human listening review is claimed.

Customer names and company names, staff names, phone numbers, emails, addresses, and reference numbers are muted. Public venue and vendor names remain audible. AI assistant persona names remain audible in the Soma and Rodrigo recordings. Private raw audio, source transcriptions, provider associations, manifests, and verification reports remain outside the repository in `/home/skeptrune/call4me-private/case-studies-2026-12-30/`.

| Page | Public audio | Source call | Duration | Mutes |
| --- | --- | --- | ---: | ---: |
| characterquilt-executive-dinner-venues | `public/static/examples/characterquilt-executive-dinner-venues.mp3` | `call_apew3fflpgvc0u2p` | 59.98 s | 2 |
| soma-insurance-agency-back-office-calls | `public/static/examples/soma-insurance-agency-back-office-calls.mp3` | `call_lwbh4wq26z49o04d` | 154.20 s | 4 |
| morph-freight-procurement-calls | `public/static/examples/morph-freight-procurement-calls.mp3` | `call_9l1glctclk5vf1lx` | 277.54 s | 5 |
| acacio-executive-assistant-calls | `public/static/examples/acacio-executive-assistant-calls.mp3` | `call_0ygokbacc96ggqmg` | 235.42 s | 4 |
| rodrigo-photo-shoot-coordination | `public/static/examples/rodrigo-photo-shoot-coordination.mp3` | `call_4a9kg3dybf7em1hj` | 84.60 s | 1 |
| richard-dumelle-lease-amendment-calls | `public/static/examples/richard-dumelle-lease-amendment-calls.mp3` | `call_uqdevl7ftxgekxt4` | 85.10 s | 6 |

## Before future edits

- Get approval from each named customer before promoting the pages beyond the blog. CharacterQuilt, Soma Insurance, Acacio, Rodrigo, and Richard are external customers. Morph is internal.
- The cover SVGs are in `public/static/blog/` under each slug.
- Run the related posts generator after changing titles, tags, or adding articles.
- Keep private phone numbers, emails, policy numbers, addresses, and family names out of any edited audio or transcript.
- The production data snapshot used for these updates is `/tmp/opencode/callbay-snapshot.db`, taken 2026-12-30. Delete it when done.
