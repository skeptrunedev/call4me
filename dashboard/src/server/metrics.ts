import type { AccountRow, AcquisitionRow, AutoTopupRow, CallRow, Cohort, CreditRow, CreditStatus, Day, EventRow, LedgerRow, Metrics, RedditAttributionRow, RedditConversionRow, RedditSpendRow, RedditVisitRow, TopupRow, UserRow } from "../shared/types";

const DAY = 24 * 60 * 60 * 1000;
const COHORT_DAYS = 7;
// Stripe statuses that still charge: the reload renews (past_due is retrying the card).
const LIVE_RELOAD = new Set(["active", "trialing", "past_due"]);
// Below this, a user has to buy more (or their reload has to land) before the next call of any length.
const LOW_BALANCE_CENTS = 200;

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The same moment one calendar month earlier, as Stripe bills monthly plans. */
function monthBefore(ms: number): number {
  const d = new Date(ms);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.getTime();
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function group<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/**
 * Product metrics for real users. Internal accounts are left out entirely. "Active" means placing an
 * outbound call; inbound calls are businesses calling back, not something the user did.
 */
export function computeMetrics(
  input: { accounts: AccountRow[]; topups: TopupRow[]; calls: CallRow[]; ledger: LedgerRow[]; redditVisits?: RedditVisitRow[]; redditSpend?: RedditSpendRow[]; redditConversions?: RedditConversionRow[]; autoTopups?: AutoTopupRow[]; events?: EventRow[]; acquisitionRows?: AcquisitionRow[] },
  internalEmails: Set<string>,
  now: number,
): Metrics {
  const accounts = input.accounts.filter((a) => !internalEmails.has((a.email ?? "").toLowerCase()));
  const ids = new Set(accounts.map((a) => a.id));
  const allTopups = input.topups.filter((t) => t.account_id === null || ids.has(t.account_id));
  const topups = allTopups.filter((t): t is TopupRow & { account_id: string; paid_at: number } => t.status === "paid" && t.account_id !== null && t.paid_at !== null && ids.has(t.account_id));
  const allCalls = input.calls.filter((c) => ids.has(c.account_id));
  const calls = allCalls.filter((c) => c.direction === "outbound");
  const ledger = new Map(input.ledger.map((l) => [l.account_id, l]));
  const topupsBy = group(topups, (t) => t.account_id);
  const callsBy = group(calls, (c) => c.account_id);
  const events = (input.events ?? []).filter((e) => e.account_id === null || ids.has(e.account_id));
  const propsOf = (e: EventRow): Record<string, unknown> => {
    try { return e.props ? (JSON.parse(e.props) as Record<string, unknown>) : {}; } catch { return {}; }
  };

  const activeDays = (id: string) => new Set((callsBy.get(id) ?? []).map((c) => utcDate(c.created_at)));
  const activated = accounts.filter((a) => callsBy.has(a.id));
  const returning = activated.filter((a) => activeDays(a.id).size >= 2);
  const paying = accounts.filter((a) => topupsBy.has(a.id));
  const monthlyLive = accounts.filter((a) => a.reload_status && LIVE_RELOAD.has(a.reload_status));
  const firstPaid = (id: string) => Math.min(...topupsBy.get(id)!.map((t) => t.paid_at));
  const paidAuto = (input.autoTopups ?? []).filter((a) => ids.has(a.account_id) && a.status === "paid");
  const failedAuto = (input.autoTopups ?? []).filter((a) => ids.has(a.account_id) && a.status === "failed");

  const summary: Metrics["summary"] = {
    users: accounts.length,
    paying: paying.length,
    activated: activated.length,
    returning: returning.length,
    activeLast7: new Set(calls.filter((c) => now - c.created_at < 7 * DAY).map((c) => c.account_id)).size,
    grossCents: topups.reduce((s, t) => s + t.amount_cents, 0),
    mrrCents: monthlyLive.reduce((s, a) => s + (a.reload_cents ?? 0), 0),
    monthlyPlans: monthlyLive.length,
    cancelledPlans: accounts.filter((a) => a.reload_status === "canceled").length,
    repeatBuyers: paying.filter((a) => topupsBy.get(a.id)!.length >= 2).length,
    spentCents: calls.reduce((s, c) => s + (c.cost_cents ?? 0), 0),
    medianMinutesToPay: median(paying.map((a) => Math.max(0, firstPaid(a.id) - a.created_at) / 60000)),
    checkoutStarted: allTopups.length,
    checkoutAbandoned: allTopups.filter((t) => t.status === "pending" && now - t.created_at > DAY).length,
    refundsCents: allTopups.filter((t) => t.status === "refunded").reduce((s, t) => s + t.amount_cents, 0),
    disputes: events.filter((e) => e.name === "payment_disputed").length,
    autoTopupPaidCents: paidAuto.reduce((s, a) => s + a.charged_cents, 0),
    autoTopupFailed: failedAuto.length,
    autoTopupSuccessRate: paidAuto.length + failedAuto.length ? paidAuto.length / (paidAuto.length + failedAuto.length) : null,
  };

  const funnel = [
    { label: "Signed up", users: accounts.length },
    { label: "Started checkout", users: new Set(allTopups.map((t) => t.account_id).filter((id): id is string => Boolean(id))).size },
    { label: "Paid", users: paying.length },
    { label: "Placed a call", users: activated.length },
    { label: "Called on 2+ days", users: returning.length },
  ];

  const outcomeCounts = new Map<string, number>();
  for (const c of calls) {
    const result = c.status === "completed" ? (c.result ?? "no recap") : c.status;
    outcomeCounts.set(result, (outcomeCounts.get(result) ?? 0) + 1);
  }
  const outcomes = [...outcomeCounts].map(([result, n]) => ({ result, calls: n })).sort((a, b) => b.calls - a.calls);

  const days: Day[] = [];
  if (accounts.length) {
    const start = Date.parse(utcDate(Math.min(...accounts.map((a) => a.created_at))));
    const signupsOn = group(accounts, (a) => utcDate(a.created_at));
    const payersOn = group(paying, (a) => utcDate(firstPaid(a.id)));
    const topupsOn = group(topups, (t) => utcDate(t.paid_at));
    const callsOn = group(calls, (c) => utcDate(c.created_at));
    for (let t = start; t <= now; t += DAY) {
      const date = utcDate(t);
      const dayCalls = callsOn.get(date) ?? [];
      days.push({
        date,
        signups: signupsOn.get(date)?.length ?? 0,
        newPaying: payersOn.get(date)?.length ?? 0,
        revenueCents: (topupsOn.get(date) ?? []).reduce((s, x) => s + x.amount_cents, 0),
        activeCallers: new Set(dayCalls.map((c) => c.account_id)).size,
        calls: dayCalls.length,
        minutes: Math.round(dayCalls.reduce((s, c) => s + (c.billed_seconds ?? 0), 0) / 60),
        doneCalls: dayCalls.filter((c) => c.result === "done").length,
      });
    }
  }

  const cohorts: Cohort[] = [...group(accounts, (a) => utcDate(a.created_at))]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, members]) => ({
      date,
      size: members.length,
      days: Array.from({ length: COHORT_DAYS }, (_, n) => {
        const eligible = members.filter((m) => now >= m.created_at + (n + 1) * DAY);
        if (!eligible.length) return null;
        const active = eligible.filter((m) =>
          (callsBy.get(m.id) ?? []).some((c) => c.created_at >= m.created_at + n * DAY && c.created_at < m.created_at + (n + 1) * DAY),
        ).length;
        return { active, eligible: eligible.length };
      }),
    }));

  const users: UserRow[] = accounts
    .map((a) => {
      const own = callsBy.get(a.id) ?? [];
      const paid = topupsBy.get(a.id) ?? [];
      return {
        email: a.email ?? a.id,
        signedUpAt: a.created_at,
        paidCents: paid.reduce((s, t) => s + t.amount_cents, 0),
        monthly: paid.some((t) => t.monthly),
        grantedCents: ledger.get(a.id)?.granted_cents ?? 0,
        balanceCents: ledger.get(a.id)?.balance_cents ?? 0,
        calls: own.length,
        activeDays: activeDays(a.id).size,
        lastCallAt: own.length ? Math.max(...own.map((c) => c.created_at)) : null,
      };
    })
    .sort((a, b) => b.signedUpAt - a.signedUpAt);

  const credits: CreditRow[] = paying.map((a) => {
    const l = ledger.get(a.id);
    const own = callsBy.get(a.id) ?? [];
    const live = !!a.reload_status && LIVE_RELOAD.has(a.reload_status) && !!a.reload_renews_at;
    const plan: CreditRow["plan"] = live ? "monthly" : a.reload_status === "canceled" ? "cancelled" : "one-time";
    // A monthly plan's period is the month before its scheduled renewal; anything else gets 30 days from its latest purchase.
    const periodEnd = live ? a.reload_renews_at! : Math.max(...topupsBy.get(a.id)!.map((t) => t.paid_at)) + 30 * DAY;
    const periodStart = live ? monthBefore(periodEnd) : periodEnd - 30 * DAY;
    const creditsCents = (l?.funded_cents ?? 0) + (l?.granted_cents ?? 0);
    const spentCents = l?.spent_cents ?? 0;
    const balanceCents = l?.balance_cents ?? 0;
    const usedPct = creditsCents ? Math.min(100, (spentCents / creditsCents) * 100) : 0;
    const elapsedPct = Math.min(100, Math.max(0, ((now - periodStart) / (periodEnd - periodStart)) * 100));
    const status: CreditStatus =
      plan === "cancelled"
        ? "cancelled"
        : spentCents === 0
          ? "not started"
          : balanceCents < LOW_BALANCE_CENTS
            ? "running low"
            : usedPct >= elapsedPct
              ? "on pace"
              : "behind";
    return {
      email: a.email ?? a.id,
      plan,
      periodEnd,
      creditsCents,
      spentCents,
      balanceCents,
      usedPct,
      elapsedPct,
      calls: own.length,
      lastCallAt: own.length ? Math.max(...own.map((c) => c.created_at)) : null,
      status,
    };
  });

  const redditVisits = (input.redditVisits ?? []).filter((v) => !v.account_id || ids.has(v.account_id));
  const redditConversions = input.redditConversions ?? [];
  const visitsById = new Map(redditVisits.map((v) => [v.id, v]));
  const visitKey = (v: Pick<RedditVisitRow, "campaign_id" | "campaign_name" | "ad_group_id" | "ad_group_name" | "audience" | "ad_id" | "ad_name" | "creative_id" | "creative_name">) =>
    [v.campaign_id || v.campaign_name || "(campaign unknown)", v.ad_group_id || v.ad_group_name || v.audience || "(audience unknown)", v.ad_id || v.ad_name || "(ad unknown)", v.creative_id || v.creative_name || "(creative unknown)"].join("\u001f");
  const label = (name: string | null, id: string | null, fallback: string) => name || id || fallback;
  const rows = new Map<string, RedditAttributionRow>();
  const rowFor = (v: Pick<RedditVisitRow, "campaign_id" | "campaign_name" | "ad_group_id" | "ad_group_name" | "audience" | "ad_id" | "ad_name" | "creative_id" | "creative_name">) => {
    const key = visitKey(v);
    let row = rows.get(key);
    if (!row) {
      row = {
        key,
        campaign: label(v.campaign_name, v.campaign_id, "(campaign unknown)"),
        audience: label(v.ad_group_name || v.audience, v.ad_group_id, "(audience unknown)"),
        ad: label(v.ad_name, v.ad_id, "(ad unknown)"),
        creative: label(v.creative_name, v.creative_id, "(creative unknown)"),
        recordedVisits: 0,
        visitors: 0,
        spendCents: 0,
        newPayingCustomers: 0,
        callingCustomers: 0,
        repeatPurchasers: 0,
        repeatUsers: 0,
        completedCalls: 0,
        resolvedTasks: 0,
        cacCents: null,
      };
      rows.set(key, row);
    }
    return row;
  };
  const visitorsByRow = new Map<string, Set<string>>();
  for (const visit of redditVisits) {
    const row = rowFor(visit);
    row.recordedVisits++;
    const visitors = visitorsByRow.get(row.key) ?? new Set<string>();
    visitors.add(visit.visitor_id);
    visitorsByRow.set(row.key, visitors);
  }
  for (const spend of input.redditSpend ?? []) {
    const existing = [...rows.values()].find((row) => {
      const parts = row.key.split("\u001f");
      return (!spend.campaign_id || parts[0] === spend.campaign_id) && (!spend.ad_group_id || parts[1] === spend.ad_group_id) && (!spend.ad_id || parts[2] === spend.ad_id) && (!spend.creative_id || parts[3] === spend.creative_id);
    });
    (existing ?? rowFor({ ...spend, audience: null })).spendCents += Math.round(spend.spend_micros / 10_000);
  }
  for (const account of accounts) {
    const visit = account.reddit_first_visit_id ? visitsById.get(account.reddit_first_visit_id) : null;
    if (!visit) continue;
    const row = rowFor(visit);
    const paid = topupsBy.get(account.id) ?? [];
    const ownCalls = callsBy.get(account.id) ?? [];
    if (paid.length) row.newPayingCustomers++;
    if (ownCalls.length) row.callingCustomers++;
    if (paid.length >= 2) row.repeatPurchasers++;
    if (activeDays(account.id).size >= 2) row.repeatUsers++;
    row.completedCalls += ownCalls.filter((call) => call.status === "completed").length;
    row.resolvedTasks += ownCalls.filter((call) => call.result === "done").length;
  }
  for (const [key, visitors] of visitorsByRow) rows.get(key)!.visitors = visitors.size;
  for (const row of rows.values()) row.cacCents = row.newPayingCustomers ? Math.round(row.spendCents / row.newPayingCustomers) : null;
  const statusCount = (status: RedditConversionRow["status"]) => redditConversions.filter((c) => c.status === status).length;
  const reddit = {
    recordedVisits: redditVisits.length,
    visitors: new Set(redditVisits.map((v) => v.visitor_id)).size,
    attributedAccounts: accounts.filter((a) => a.reddit_first_visit_id && visitsById.has(a.reddit_first_visit_id)).length,
    spendCents: [...rows.values()].reduce((sum, row) => sum + row.spendCents, 0),
    deliveries: { sent: statusCount("sent"), pending: statusCount("pending"), failed: statusCount("failed"), blocked: statusCount("blocked") },
    rows: [...rows.values()].sort((a, b) => b.spendCents - a.spendCents || b.newPayingCustomers - a.newPayingCustomers || b.recordedVisits - a.recordedVisits),
    recentConversions: [...redditConversions].sort((a, b) => b.event_at - a.event_at).slice(0, 50),
  };

  const outboundAnswered = calls.filter((c) => c.answered_at !== null && c.answered_at !== undefined);
  const outboundCompleted = calls.filter((c) => c.status === "completed");
  const outboundDone = calls.filter((c) => c.result === "done");
  const inbound = allCalls.filter((c) => c.direction === "inbound");
  const avg = (values: number[]) => (values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0);
  const quality: Metrics["quality"] = {
    outboundAnswered: outboundAnswered.length,
    outboundCompleted: outboundCompleted.length,
    outboundAnsweredRate: calls.length ? outboundAnswered.length / calls.length : 0,
    doneRate: calls.length ? outboundDone.length / calls.length : 0,
    avgHoldSeconds: Math.round(avg(outboundAnswered.map((c) => c.hold_seconds ?? 0))),
    avgPersonSeconds: Math.round(avg(outboundAnswered.map((c) => c.person_seconds ?? 0))),
    inboundCalls: inbound.length,
    inboundAnswered: inbound.filter((c) => c.answered_at !== null && c.answered_at !== undefined).length,
    inboundResolved: inbound.filter((c) => c.result === "done").length,
  };

  const countryRows = new Map<string, { country: string; calls: number; seconds: number; revenueCents: number; zdrCalls: number; priceSum: number; priceN: number }>();
  for (const c of calls) {
    const country = c.destination_country || "unknown";
    const row = countryRows.get(country) ?? { country, calls: 0, seconds: 0, revenueCents: 0, zdrCalls: 0, priceSum: 0, priceN: 0 };
    row.calls++;
    row.seconds += c.billed_seconds ?? 0;
    row.revenueCents += c.cost_cents ?? 0;
    if (c.zdr === 1) row.zdrCalls++;
    if (c.price_cents != null) { row.priceSum += c.price_cents; row.priceN++; }
    countryRows.set(country, row);
  }
  const channelRows = new Map<string, { channel: string; calls: number; answered: number; done: number; revenueCents: number }>();
  for (const c of calls) {
    const channel = c.channel || "unknown";
    const row = channelRows.get(channel) ?? { channel, calls: 0, answered: 0, done: 0, revenueCents: 0 };
    row.calls++;
    if (c.answered_at !== null && c.answered_at !== undefined) row.answered++;
    if (c.result === "done") row.done++;
    row.revenueCents += c.cost_cents ?? 0;
    channelRows.set(channel, row);
  }
  const economics: Metrics["economics"] = {
    byCountry: [...countryRows.values()]
      .map((r) => ({ country: r.country, calls: r.calls, minutes: Math.round(r.seconds / 60), revenueCents: r.revenueCents, zdrCalls: r.zdrCalls, avgPricePerMinuteCents: r.priceN ? Math.round(r.priceSum / r.priceN) : null }))
      .sort((a, b) => b.revenueCents - a.revenueCents || b.calls - a.calls),
    byChannel: [...channelRows.values()].sort((a, b) => b.calls - a.calls),
  };

  const emailCampaigns = new Map<string, { campaign: string; sent: Set<string>; opened: Set<string>; clicked: Set<string>; sentAt: Map<string, number> }>();
  for (const e of events) {
    if (e.name !== "email_sent" && e.name !== "email_opened" && e.name !== "email_clicked") continue;
    const campaign = String(propsOf(e).campaign ?? "unknown");
    const row = emailCampaigns.get(campaign) ?? { campaign, sent: new Set<string>(), opened: new Set<string>(), clicked: new Set<string>(), sentAt: new Map<string, number>() };
    if (e.account_id) {
      if (e.name === "email_sent") {
        row.sent.add(e.account_id);
        const prev = row.sentAt.get(e.account_id);
        if (prev === undefined || e.created_at < prev) row.sentAt.set(e.account_id, e.created_at);
      } else if (e.name === "email_opened") row.opened.add(e.account_id);
      else row.clicked.add(e.account_id);
    }
    emailCampaigns.set(campaign, row);
  }
  const emails: Metrics["emails"] = [...emailCampaigns.values()]
    .map((row) => {
      let calledAfter = 0;
      let paidAfter = 0;
      for (const [accountId, sentAt] of row.sentAt) {
        if ((callsBy.get(accountId) ?? []).some((c) => c.created_at >= sentAt)) calledAfter++;
        if ((topupsBy.get(accountId) ?? []).some((t) => t.paid_at >= sentAt)) paidAfter++;
      }
      return { campaign: row.campaign, sent: row.sent.size, opened: row.opened.size, clicked: row.clicked.size, calledAfter, paidAfter };
    })
    .sort((a, b) => b.sent - a.sent);

  const promotions = new Map<string, { promotion: string; checkouts: number; paid: number }>();
  const topupBySession = new Map(allTopups.filter((t) => t.stripe_session_id).map((t) => [t.stripe_session_id!, t]));
  for (const e of events) {
    if (e.name !== "checkout_started") continue;
    const p = propsOf(e);
    const promotion = String(p.promotion ?? "(none)");
    const row = promotions.get(promotion) ?? { promotion, checkouts: 0, paid: 0 };
    row.checkouts++;
    if (p.transaction_id && topupBySession.get(String(p.transaction_id))?.status === "paid") row.paid++;
    promotions.set(promotion, row);
  }
  const promotionRows = [...promotions.values()].sort((a, b) => b.checkouts - a.checkouts);

  const recentEvents = events.filter((e) => now - e.created_at < 30 * DAY);
  const eventRows = new Map<string, { name: string; count: number; accounts: Set<string> }>();
  for (const e of recentEvents) {
    const row = eventRows.get(e.name) ?? { name: e.name, count: 0, accounts: new Set<string>() };
    row.count++;
    if (e.account_id) row.accounts.add(e.account_id);
    eventRows.set(e.name, row);
  }
  const eventSummary: Metrics["events"] = [...eventRows.values()]
    .map((r) => ({ name: r.name, count: r.count, accounts: r.accounts.size }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 50);

  const pageViews = events.filter((e) => e.name === "page_view");
  const aiFetches = events.filter((e) => e.name === "ai_fetch");
  const tally = (rows: EventRow[], key: (e: EventRow) => string | null | undefined) => {
    const m = new Map<string, number>();
    for (const row of rows) {
      const k = key(row);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m].map(([value, count]) => [value, count] as const);
  };
  const acqRows = input.acquisitionRows ?? [];
  const acquisition: Metrics["acquisition"] = acqRows.length
    ? {
        pageViews: Number(acqRows.find((r) => r.kind === "total_view")?.count ?? 0),
        aiFetches: Number(acqRows.find((r) => r.kind === "total_ai")?.count ?? 0),
        topSources: acqRows.filter((r) => r.kind === "source").map((r) => ({ source: r.value, count: Number(r.count) })),
        topPages: acqRows.filter((r) => r.kind === "page").map((r) => ({ path: r.value, count: Number(r.count) })),
        aiAgents: acqRows.filter((r) => r.kind === "agent").map((r) => ({ agent: r.value, count: Number(r.count) })),
      }
    : {
        pageViews: pageViews.length,
        aiFetches: aiFetches.length,
        topSources: tally(pageViews, (e) => String(propsOf(e).source ?? "(direct)")).map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count).slice(0, 12),
        topPages: tally(pageViews, (e) => String(propsOf(e).path ?? "unknown")).map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count).slice(0, 12),
        aiAgents: tally(aiFetches, (e) => String(propsOf(e).agent ?? "unknown")).map(([agent, count]) => ({ agent, count })).sort((a, b) => b.count - a.count).slice(0, 12),
      };

  return { generatedAt: now, summary, funnel, outcomes, quality, economics, emails, promotions: promotionRows, events: eventSummary, acquisition, days, cohorts, users, credits, reddit };
}
