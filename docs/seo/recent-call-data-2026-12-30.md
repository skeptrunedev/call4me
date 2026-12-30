# Recent call data brief, December 30, 2026

Fresh read-only snapshot of production D1 taken December 30, 2026 at 8:25am PT. Covers the trailing seven days, Dec 23 8:26am PT to Dec 30 8:25am PT, compared with the prior seven days, Dec 16 to Dec 23. Outbound customer calls only; the eight internal accounts used in the holiday brief (`me@skeptrune.com`, `nicholas.khami@gmail.com`, `khamikeira@gmail.com`, and the review/probe accounts) are excluded. The snapshot is not a point-in-time copy; rows written while it ran may be absent. It holds customer data, so the local copy was deleted after aggregation.

## Headline numbers

| Measure | Dec 23 to Dec 30 | Dec 16 to Dec 23 |
| --- | ---: | ---: |
| Customer outbound calls | 1,314 | 1,286 |
| Active customer accounts | 162 | 129 |
| Accounts created in window | 62 | 37 |
| Older accounts active in window | 100 | 92 |
| Top 5 account share of calls | 31.9% | 46.1% |
| Billed minutes | 2,796.2 | 3,597.3 |
| Median billed call length | 75 seconds | 92.5 seconds |
| Calls to numbers outside US/Canada | 43.1% | 19.1% |

Daily customer outbound calls in Pacific time: Dec 23, 62; Dec 24, 236; Dec 25, 62; Dec 26, 188; Dec 27, 111; Dec 28, 287; Dec 29, 193; Dec 30 partial to 8:25am, 175.

## Status and outcome

| Status | Dec 23 to Dec 30 | Dec 16 to Dec 23 |
| --- | ---: | ---: |
| completed | 1,074 | 1,142 |
| no_answer | 156 | 89 |
| busy | 39 | 33 |
| failed | 45 | 22 |

| Outcome result | Dec 23 to Dec 30 | Dec 16 to Dec 23 |
| --- | ---: | ---: |
| done | 220 | 172 |
| partial | 393 | 363 |
| voicemail | 192 | 280 |
| not_possible | 151 | 160 |
| call_back_later | 107 | 132 |
| none / unanswered | 251 | 179 |

## What customers called about

Top recorded categories in the trailing week: general 1,191; restaurant 63; medical 24; auto_service 17; personal_care 7; veterinary 6; home_service 4; flight_change 2. Prior week: general 1,102; restaurant 54; dental 44; medical 33; home_service 22; personal_care 18; veterinary 5; auto_sales 3; auto_service 2; flight_change 2; internet_existing_account 1.

## Destinations

Top destination countries in the trailing week, parsed from the called E.164 number: US 734, Turkey 89, UAE 68, Spain 63, Thailand 50, Singapore 36, Germany 33, Italy 28, Israel 26, Philippines 23, Japan 17, Nepal 17, Netherlands 12, France 11, UK 11. Prior week: US 997, Thailand 68, Spain 56, Canada 39, UAE 34, Italy 11, Japan 9, Finland 9, Denmark 9, Cyprus 9, France 8, UK 6, Sweden 5, Puerto Rico 4, Malta 4. Country is the destination number's country, not the caller's location.

## Pitch angles

- Holiday-week accounts grew 26% against the prior week (162 active accounts vs 129), while total calls held nearly flat (1,314 vs 1,286); 62 of those accounts were created in the window.
- Calls to numbers outside the US and Canada more than doubled in share, from 19.1% to 43.1%, led by Turkey, the UAE, Spain, Thailand and Singapore.
- Outcomes marked done rose 28% (220 vs 172) and voicemail fell 31% (192 vs 280), while median billed call length dropped to 75 seconds from 92.5 seconds.
- The top five accounts placed 31.9% of calls, down from 46.1% the prior week: a wider set of users made up the holiday week.


## Big-data snapshot: December 2026 and all-time

From the same December 30, 2026 snapshot, customer outbound calls only (eight internal/test accounts excluded):

- **5,215 customer outbound calls in December** through December 30 at 8:25am PT, from **335 active accounts** and **182 accounts created in December**.
- **12,117 outbound customer calls since September 28, 2026**, from **536 accounts**, totaling **31,658 billed minutes**. December alone accounted for 14,671 billed minutes.
- Growth in monthly outbound calls: October 2,545 from 184 accounts; November 4,280 from 247 accounts; December 5,215 from 335 accounts.
- December connection rate: 4,524 completed out of 5,215 (**86.7%**). Status breakdown: no answer 426, failed 146, busy 119.
- Outcomes among December completed calls: partial 1,465 (32.4%), voicemail 1,021 (22.6%), done 776 (17.2%), not possible 541 (12.0%), call back later 487 (10.8%), no outcome 234 (5.2%).
- December median billed call length: **93 seconds**.
- December calls reached **46 countries**; **24.8% were outside the US and Canada**. Top countries after the US (3,713) and Canada (187): Spain 180, UAE 138, Thailand 124, Greece 106, Italy 94, Turkey 89, Japan 69, France 58, Switzerland 48, Germany 47, Israel 43, Singapore 38.
- December categories: general 4,550; restaurant 243; medical 146; home service 104; dental 50; auto service 40; personal care 40; veterinary 26.
- Top five accounts placed 31.4% of December calls.

**Big-data headlines:** "AI phone calls more than doubled in three months: 2,545 in October to 5,215 in December" and "We analyzed 12,117 outbound AI phone calls from 536 accounts; 86.7% connected in December and one in four went outside the US and Canada."

**Big-data caveats:** these are customer accounts on call4me, not a representative sample of the population; some high-volume accounts are concentrated (top five = 31.4% in December); outcome labels are generated summaries, not independently verified task successes; December runs through Dec 30 at 8:25am PT. Inbound calls (981 all-time) are excluded from the outbound totals above.

## Caveats

- Trailing seven days ending Dec 30 at 8:25am PT; Dec 30 is partial.
- Single-week holiday data, not a national market study. Calls come from paying and free customer accounts; a few accounts still dominate and one account's PS5 hunt is concentrated.
- Outcome labels come from call summaries and are not a success guarantee; a done call is a recorded business interaction, not an independently verified purchase or booking.
- Billed seconds include phone menus and hold time; they are not the same as time to a first live person.
- Countries come from destination number parsing; one number prefix can cover multiple territories if parsing falls back.
