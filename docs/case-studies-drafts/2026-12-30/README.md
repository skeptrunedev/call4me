# call4me case study drafts (2026-12-30)

These are draft pages only. They are not imported in `src/content/blog/index.ts` yet, so they do not publish with a normal site build.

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

## Draft pages

1. `characterquilt-executive-dinner-venues.md`: field marketing and private dining venue sourcing. Paid $770.
2. `soma-insurance-agency-back-office-calls.md`: commercial insurance brokerage back office. Paid $600.
3. `morph-freight-procurement-calls.md`: freight, carrier traces, equipment sourcing, and live handoff. Paid $321.83.
4. `acacio-executive-assistant-calls.md`: executive assistant and chief of staff calls. Paid $260.
5. `rodrigo-photo-shoot-coordination.md`: restaurant menu photo shoot scheduling and follow up. Paid $75.
6. `richard-dumelle-lease-amendment-calls.md`: small landlord lease amendment. Paid $10.

Patterns that already have live content or need a policy decision before drafting a page:

- COBRA and benefits admin: the live post `src/content/blog/justworks-customer-service.md` already covers Riley Edmunds's Justworks COBRA call. Riley is a paying customer at $100.
- Local stock and price checks: `src/content/blog/call-a-store-to-check-stock.md`, `src/content/blog/ps5-in-stock-near-me.md`, and the `/check-store-stock` page already cover the workflow. Paid users include M Rubin at $220 and Jesse Underhill at $95.
- Outbound sales and appointment setting: RankSurge (Tom Wang) paid $130 and has 315 outreach calls, Kamran Rahman paid $20 with 34 discovery-call briefs, and MJ Cargo Trailers paid $35. Review the public `/rules` copy before publishing a cold-call case study, since the rules currently say no telemarketing or sales calls.
- Small landlord late commercial rent: Antoine Bourget paid $10 and placed one French call to a commercial tenant about a $2,010 balance; the tenant offered a partial schedule. Richard DuMelle's lease amendment page covers the adjacent landlord workflow in more detail.

## Before publishing

- Get approval from each named customer before publishing. CharacterQuilt, Soma Insurance, Acacio, Rodrigo, and Richard are external customers. Morph is internal.
- Add cover SVGs for each slug in `public/static/blog/`, or replace the default image paths.
- Add the six markdown files and imports to `src/content/blog/index.ts`, then run the related posts generator if the page links require it.
- Review every call excerpt against the saved production call outcome and keep private phone numbers, emails, policy numbers, addresses, and family names out of the published version.
- The production data snapshot used for these drafts is `/tmp/opencode/callbay-snapshot.db`, taken 2026-12-30. Delete it when done.
