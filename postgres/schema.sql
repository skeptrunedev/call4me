-- Postgres schema for call4me, converted from the final D1 SQLite schema.

-- better-auth tables (Postgres types)
create table "user" ("id" text default gen_random_uuid()::text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "session" ("id" text default gen_random_uuid()::text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);

create table "account" ("id" text default gen_random_uuid()::text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table "verification" ("id" text default gen_random_uuid()::text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table "jwks" ("id" text default gen_random_uuid()::text not null primary key, "publicKey" text not null, "privateKey" text not null, "createdAt" timestamptz not null, "expiresAt" timestamptz, "alg" text, "crv" text);

create table "oauthClient" ("id" text default gen_random_uuid()::text not null primary key, "clientId" text not null unique, "clientSecret" text, "clientDiscoveryId" text, "disabled" boolean, "skipConsent" boolean, "enableEndSession" boolean, "subjectType" text, "scopes" jsonb, "clientCredentialsScopes" jsonb, "userId" text references "user" ("id") on delete cascade, "createdAt" timestamptz, "updatedAt" timestamptz, "name" text, "uri" text, "icon" text, "contacts" jsonb, "tos" text, "policy" text, "softwareId" text, "softwareVersion" text, "softwareStatement" text, "redirectUris" jsonb not null, "postLogoutRedirectUris" jsonb, "backchannelLogoutUri" text, "backchannelLogoutSessionRequired" boolean, "tokenEndpointAuthMethod" text, "applicationType" text, "jwks" text, "jwksUri" text, "grantTypes" jsonb, "responseTypes" jsonb, "requirePKCE" boolean, "dpopBoundAccessTokens" boolean, "referenceId" text, "metadata" jsonb);

create table "oauthResource" ("id" text default gen_random_uuid()::text not null primary key, "identifier" text not null unique, "name" text not null, "accessTokenTtl" integer, "refreshTokenTtl" integer, "signingAlgorithm" text, "signingKeyId" text, "allowedScopes" jsonb, "customClaims" jsonb, "dpopBoundAccessTokensRequired" boolean, "disabled" boolean, "createdAt" timestamptz, "updatedAt" timestamptz, "policyVersion" integer, "metadata" jsonb);

create table "oauthClientResource" ("id" text default gen_random_uuid()::text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "resourceId" text not null references "oauthResource" ("identifier") on delete cascade, "metadata" jsonb, "createdAt" timestamptz);

create table "oauthRefreshToken" ("id" text default gen_random_uuid()::text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text not null references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "expiresAt" timestamptz not null, "createdAt" timestamptz not null, "revoked" timestamptz, "rotatedAt" timestamptz, "rotationReplayResponse" text, "rotationReplayExpiresAt" timestamptz, "authTime" timestamptz, "confirmation" jsonb, "scopes" jsonb not null);

create table "oauthAccessToken" ("id" text default gen_random_uuid()::text not null primary key, "token" text not null unique, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "sessionId" text references "session" ("id") on delete set null, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "authorizationCodeId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "refreshId" text references "oauthRefreshToken" ("id") on delete cascade, "expiresAt" timestamptz not null, "createdAt" timestamptz not null, "revoked" timestamptz, "confirmation" jsonb, "scopes" jsonb not null);

create table "oauthConsent" ("id" text default gen_random_uuid()::text not null primary key, "clientId" text not null references "oauthClient" ("clientId") on delete cascade, "userId" text references "user" ("id") on delete cascade, "referenceId" text, "resources" jsonb, "requestedUserInfoClaims" jsonb, "scopes" jsonb not null, "createdAt" timestamptz not null, "updatedAt" timestamptz not null);

create table "oauthClientAssertion" ("id" text default gen_random_uuid()::text not null primary key, "expiresAt" timestamptz not null);

create table "rateLimit" ("id" text default gen_random_uuid()::text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);

create index "session_userId_idx" on "session" ("userId");

create index "account_userId_idx" on "account" ("userId");

create index "verification_identifier_idx" on "verification" ("identifier");

create index "oauthClient_userId_idx" on "oauthClient" ("userId");

create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");

create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");

create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");

create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");

create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");

create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");

create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");

create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");

create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");

create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");

create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");

create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");

create index "oauthConsent_userId_idx" on "oauthConsent" ("userId");

create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  key_hash TEXT UNIQUE,
  key_prefix TEXT,
  phone_number TEXT UNIQUE,
  created_at BIGINT NOT NULL
, stripe_customer_id TEXT, user_id TEXT, email_opt_out BIGINT NOT NULL DEFAULT 0, key_sealed TEXT, ga_client_id TEXT, ga_signup_at BIGINT, meta_fbp TEXT, meta_fbc TEXT, first_touch TEXT, reddit_first_visit_id TEXT, reddit_last_visit_id TEXT, sales_calls BIGINT NOT NULL DEFAULT 0, found_via TEXT, zdr BIGINT NOT NULL DEFAULT 0, unmetered BIGINT NOT NULL DEFAULT 0, answer_calls BIGINT NOT NULL DEFAULT 1, low_balance_refused_at BIGINT, low_balance_email_at BIGINT, low_balance_email_claim_until BIGINT, incoming_call_emails_since BIGINT, low_balance_inbound_at BIGINT, auto_topup_cents BIGINT, auto_topup_below_cents BIGINT, auto_topup_payment_method TEXT, auto_topup_card TEXT, auto_topup_error TEXT, auto_topup_claim_until BIGINT, auto_topup_customer_id TEXT);

CREATE TABLE auto_topups (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  cents BIGINT NOT NULL, -- credits it adds
  charged_cents BIGINT NOT NULL, -- what the card pays: less with the customer's lifetime discount
  status TEXT NOT NULL, -- pending, paid, failed, refunded
  payment_intent_id TEXT,
  error TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE blocked_numbers (
  number TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE blog_comments (
  id TEXT PRIMARY KEY,
  post_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,           -- never shown
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'removed')),
  ip TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE blog_likes (
  post_slug TEXT NOT NULL,
  reader TEXT NOT NULL,          -- opaque id from the cb_reader cookie
  created_at BIGINT NOT NULL,
  PRIMARY KEY (post_slug, reader)
);

CREATE TABLE blog_sends (
  post_slug TEXT PRIMARY KEY,
  sent_at BIGINT NOT NULL,
  recipients BIGINT NOT NULL
);

CREATE TABLE call_provider_legs (
  call_control_id TEXT PRIMARY KEY,
  call_leg_id TEXT NOT NULL
);

CREATE TABLE call_questions (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  asked_at BIGINT NOT NULL,
  answered_at BIGINT
);

CREATE TABLE call_webhook_deliveries (
  id TEXT PRIMARY KEY DEFAULT ('evt_' || replace(gen_random_uuid()::text, '-', '')),
  webhook_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  event TEXT NOT NULL,
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  question_id TEXT,
  occurred_at BIGINT NOT NULL DEFAULT (floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint),
  next_at BIGINT NOT NULL DEFAULT 0,
  attempts BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE call_webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  url_sealed TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  events TEXT NOT NULL CHECK (jsonb_typeof(events::jsonb) = 'array'),
  created_at BIGINT NOT NULL,
  tested_at BIGINT,
  last_attempt_at BIGINT,
  last_event TEXT,
  last_status BIGINT,
  retry_at BIGINT,
  UNIQUE (account_id, url_hash)
);

CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'outbound' CHECK (direction IN ('outbound', 'inbound')),
  to_number TEXT NOT NULL,
  from_number TEXT,
  business TEXT NOT NULL,
  goal TEXT NOT NULL,
  brief TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'dialing', 'in_progress', 'completed', 'no_answer', 'busy', 'failed', 'canceled')),
  telnyx_call_control_id TEXT UNIQUE,
  answered_at BIGINT,
  ended_at BIGINT,
  billed_seconds BIGINT,
  cost_cents BIGINT,
  outcome TEXT,
  transcript TEXT,
  hangup_cause TEXT,
  error TEXT,
  created_at BIGINT NOT NULL
, hold_cents BIGINT, category TEXT, callback_for TEXT, ring_number TEXT, hangup_source TEXT, end_reason TEXT, hold_seconds BIGINT NOT NULL DEFAULT 0, hold_since BIGINT, idempotency_key TEXT, idempotency_hash TEXT, person_seconds BIGINT NOT NULL DEFAULT 0, person_since BIGINT, sip_hangup_cause TEXT, audio_at BIGINT, audio_lost_at BIGINT, zdr BIGINT NOT NULL DEFAULT 0, purged_at BIGINT, purge_attempts BIGINT NOT NULL DEFAULT 0, purge_next_at BIGINT, low_credit_at BIGINT, low_credit_deadline_at BIGINT, low_credit_minutes BIGINT, low_credit_email_sent_at BIGINT, low_credit_email_rejected_at BIGINT, low_credit_email_claim_until BIGINT, delete_requested_at BIGINT, incoming_email_sent_at BIGINT, incoming_email_rejected_at BIGINT, incoming_email_claim_until BIGINT, callback_tasks TEXT, limit_at BIGINT, price_cents BIGINT);

CREATE TABLE code_sign_ins (
  attempt TEXT PRIMARY KEY,
  set_cookie TEXT,
  expires_at BIGINT NOT NULL
);

CREATE TABLE drip_sends (
  account_id TEXT NOT NULL,
  step TEXT NOT NULL,
  sent_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, step)
);

CREATE TABLE email_templates (
  key TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE email_unsubscribe_tokens (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL
);

CREATE TABLE indexnow_sent (
  url TEXT PRIMARY KEY,
  lastmod TEXT NOT NULL,   -- the sitemap lastmod when sent; '' for pages without one
  sent_at BIGINT NOT NULL
);

CREATE TABLE key_resets (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);

CREATE TABLE "ledger" (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('topup', 'reload', 'hold', 'release', 'call', 'refund', 'adjustment', 'number')),
  ref TEXT NOT NULL UNIQUE,
  note TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE meta_conversions (
  conversion_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  event_at BIGINT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'blocked')),
  attempts BIGINT NOT NULL DEFAULT 0,
  last_http_status BIGINT,
  last_error TEXT,
  last_response TEXT,
  last_attempt_at BIGINT,
  delivered_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE(event_name, source_ref)
);

CREATE TABLE number_offers (
  country TEXT PRIMARY KEY,
  available BIGINT NOT NULL,
  reason TEXT,
  upfront_cents BIGINT,
  monthly_cents BIGINT,
  checked_at BIGINT NOT NULL
);

CREATE TABLE "numbers" (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,          -- E.164
  country TEXT NOT NULL,               -- ISO 3166-1 alpha-2
  number_type TEXT NOT NULL,           -- Telnyx phone_number_type: local, mobile, national, toll_free
  included BIGINT NOT NULL DEFAULT 0, -- 1 for the free first number; never billed, never released
  monthly_cents BIGINT NOT NULL,      -- what each renewal takes from the balance (0 when included)
  paid_through BIGINT,                -- ms; renewal is due here. NULL when included, or while pending
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'released', 'failed')),
  created_at BIGINT NOT NULL,
  released_at BIGINT,
  order_id TEXT                        -- the carrier's number order, for a number bought after this
, shared BIGINT NOT NULL DEFAULT 0, renewal_notice_at BIGINT, renewal_email_sent_at BIGINT, renewal_email_rejected_at BIGINT, renewal_email_claim_until BIGINT, swapped_at BIGINT);

CREATE TABLE "outreach" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('creator', 'press', 'prospect')),
  platform TEXT,
  audience TEXT,
  profile_url TEXT,
  x_handle TEXT,
  email TEXT,
  other_contact TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'drafted', 'sent', 'replied', 'won', 'declined', 'no_contact')),
  message TEXT,
  sent_via TEXT CHECK (sent_via IN ('x', 'email', 'other')),
  sent_at BIGINT,
  replied_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE payment_notices (
  ledger_id TEXT PRIMARY KEY,
  sent_at BIGINT NOT NULL
);

CREATE TABLE profiles (
  account_id TEXT PRIMARY KEY,
  fields TEXT NOT NULL DEFAULT '{}',
  updated_at BIGINT NOT NULL
);

CREATE TABLE reddit_ad_spend (
  date TEXT NOT NULL,
  campaign_id TEXT NOT NULL DEFAULT '',
  campaign_name TEXT,
  ad_group_id TEXT NOT NULL DEFAULT '',
  ad_group_name TEXT,
  ad_id TEXT NOT NULL DEFAULT '',
  ad_name TEXT,
  creative_id TEXT NOT NULL DEFAULT '',
  creative_name TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  spend_micros BIGINT NOT NULL,
  synced_at BIGINT NOT NULL,
  PRIMARY KEY (date, campaign_id, ad_group_id, ad_id, creative_id)
);

CREATE TABLE reddit_conversions (
  conversion_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  visit_id TEXT,
  event_name TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  event_at BIGINT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'blocked')),
  attempts BIGINT NOT NULL DEFAULT 0,
  last_http_status BIGINT,
  last_error TEXT,
  last_response TEXT,
  last_attempt_at BIGINT,
  delivered_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE(event_name, source_ref)
);

CREATE TABLE reddit_visits (
  id TEXT PRIMARY KEY,
  visitor_id TEXT NOT NULL,
  account_id TEXT,
  rdt_cid TEXT,
  campaign_id TEXT,
  campaign_name TEXT,
  ad_group_id TEXT,
  ad_group_name TEXT,
  audience TEXT,
  ad_id TEXT,
  ad_name TEXT,
  creative_id TEXT,
  creative_name TEXT,
  landing TEXT NOT NULL,
  referrer_host TEXT,
  ip_address TEXT,
  user_agent TEXT,
  visited_at BIGINT NOT NULL
);

CREATE TABLE reloads (
  subscription_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  cents BIGINT,
  status TEXT,
  renews_at BIGINT
);

CREATE TABLE scheduled_calls (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  call_at BIGINT NOT NULL,
  to_number TEXT NOT NULL,
  business TEXT NOT NULL,
  goal TEXT NOT NULL,
  input TEXT NOT NULL,
  surface TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'dialing', 'placed', 'failed', 'canceled')),
  call_id TEXT,
  error TEXT,
  created_at BIGINT NOT NULL
, idempotency_key TEXT, idempotency_hash TEXT);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE signup_notices (
  account_id TEXT PRIMARY KEY,
  sent_at BIGINT NOT NULL
);

CREATE TABLE sms_consent_events (
  id BIGSERIAL PRIMARY KEY,
  account_id TEXT NOT NULL,
  verified_number_id TEXT,
  phone_number TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('subscribe', 'revoke')),
  consented_at BIGINT NOT NULL,
  revoked_at BIGINT,
  disclosure_version TEXT NOT NULL,
  disclosure_text TEXT NOT NULL,
  created_at BIGINT NOT NULL, program TEXT NOT NULL DEFAULT 'alerts' CHECK (program IN ('alerts', 'texts')),
  CHECK ((action = 'subscribe' AND revoked_at IS NULL) OR (action = 'revoke' AND revoked_at IS NOT NULL))
);

CREATE TABLE sms_inboxes (
  id TEXT PRIMARY KEY,
  number_id TEXT NOT NULL UNIQUE,
  profile_id TEXT NOT NULL UNIQUE,
  enabled_at BIGINT NOT NULL,
  sending BIGINT NOT NULL DEFAULT 0 CHECK(sending IN (0, 1))
);

CREATE TABLE sms_mcp_grants (
  inbox_id TEXT NOT NULL,
  consent_id TEXT NOT NULL,
  can_send BIGINT NOT NULL CHECK(can_send IN (0, 1)),
  granted_at BIGINT NOT NULL,
  PRIMARY KEY (inbox_id, consent_id)
);

CREATE TABLE sms_messages (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE DEFAULT ('txt_' || replace(gen_random_uuid()::text, '-', '')),
  inbox_id TEXT NOT NULL,
  peer TEXT NOT NULL,
  request_id TEXT UNIQUE,
  provider_id TEXT UNIQUE,
  body_sealed TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('received','submitting','queued','sent','delivered','failed','unconfirmed')),
  created_at BIGINT NOT NULL,
  permission TEXT,
  opt_out BIGINT CHECK(opt_out IN (0, 1)),
  CHECK ((status = 'received' AND provider_id IS NOT NULL AND request_id IS NULL) OR
         (status <> 'received' AND request_id IS NOT NULL AND permission IS NOT NULL))
);

CREATE TABLE sms_threads (
  id TEXT PRIMARY KEY DEFAULT (replace(gen_random_uuid()::text, '-', '')),
  inbox_id TEXT NOT NULL,
  peer TEXT NOT NULL,
  last_seq BIGINT NOT NULL,
  last_at BIGINT NOT NULL,
  blocked BIGINT NOT NULL,
  preference_at BIGINT NOT NULL,
  UNIQUE(inbox_id, peer)
);

CREATE TABLE stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at BIGINT NOT NULL
);

CREATE TABLE subscribers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'active', 'unsubscribed')),
  token TEXT NOT NULL,           -- confirms and unsubscribes
  ip TEXT,
  created_at BIGINT NOT NULL,
  confirmed_at BIGINT,
  unsubscribed_at BIGINT
);

CREATE TABLE supporters (
  account_id TEXT PRIMARY KEY,
  stripe_customer_id TEXT NOT NULL,
  stripe_subscription_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,                -- Stripe's subscription status (active, trialing, past_due, canceled, ...)
  current_period_end BIGINT,          -- ms; access lasts until here even when canceled
  checked_at BIGINT NOT NULL,         -- last time the status was confirmed with Stripe
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE topup_bonus_grants (
  payment_ledger_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  payment_cents BIGINT NOT NULL,
  bonus_cents BIGINT NOT NULL,
  percent BIGINT NOT NULL,
  claim TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  emailed_at BIGINT,
  email_claim_until BIGINT
);

CREATE TABLE topup_bonuses (
  account_id TEXT PRIMARY KEY,
  percent BIGINT NOT NULL CHECK (percent BETWEEN 1 AND 100),
  remaining BIGINT CHECK (remaining IS NULL OR remaining > 0),
  note TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE topups (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  email TEXT,
  amount_cents BIGINT NOT NULL,
  stripe_session_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refunded')),
  key_revealed BIGINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  paid_at BIGINT
, monthly BIGINT NOT NULL DEFAULT 0, ga_client_id TEXT, ga_session_id TEXT, meta_fbp TEXT, meta_fbc TEXT, meta_ip TEXT, meta_user_agent TEXT, first_touch TEXT, reddit_visit_id TEXT, auto_topup_cents BIGINT, auto_topup_below_cents BIGINT, auto_topup_choice TEXT);

CREATE TABLE verified_numbers (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  phone_number TEXT NOT NULL,          -- E.164
  country TEXT NOT NULL,               -- ISO 3166-1 alpha-2
  method TEXT NOT NULL CHECK (method IN ('sms', 'call')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'verified', 'expired', 'removed')),
  attempts BIGINT NOT NULL DEFAULT 0, -- codes submitted that the carrier refused
  created_at BIGINT NOT NULL,         -- when the code was requested
  verified_at BIGINT,
  removed_at BIGINT
);

CREATE TABLE voice_deploys (
  id BIGINT PRIMARY KEY CHECK (id = 1),
  locked_until BIGINT NOT NULL
);

CREATE TABLE webhook_mcp_grants (
  consent_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  granted_at BIGINT NOT NULL
);

CREATE INDEX accounts_low_balance_refused ON accounts(low_balance_refused_at) WHERE low_balance_refused_at IS NOT NULL;

CREATE UNIQUE INDEX accounts_user ON accounts(user_id);

CREATE INDEX auto_topups_account ON auto_topups (account_id, created_at);

CREATE UNIQUE INDEX auto_topups_one_pending ON auto_topups (account_id) WHERE status = 'pending';

CREATE INDEX blog_comments_ip ON blog_comments(ip, created_at);

CREATE INDEX blog_comments_post ON blog_comments(post_slug, status, created_at);

CREATE INDEX call_questions_call ON call_questions(call_id, asked_at);

CREATE INDEX call_questions_open ON call_questions (call_id) WHERE answer IS NULL;

CREATE INDEX call_webhook_call ON call_webhook_deliveries(call_id);

CREATE INDEX call_webhook_due ON call_webhook_deliveries(next_at);

CREATE INDEX call_webhook_subscription ON call_webhook_deliveries(webhook_id);

CREATE INDEX calls_account_ordered ON calls (account_id, created_at DESC, id DESC);

CREATE INDEX calls_callback_for ON calls(callback_for);

CREATE INDEX calls_delete_pending ON calls(delete_requested_at) WHERE delete_requested_at IS NOT NULL AND purged_at IS NULL;

CREATE UNIQUE INDEX calls_idempotency ON calls(account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX calls_incoming_email_pending ON calls(ended_at) WHERE direction = 'inbound' AND answered_at IS NOT NULL AND incoming_email_sent_at IS NULL AND incoming_email_rejected_at IS NULL;

CREATE INDEX calls_low_credit_pending ON calls(low_credit_deadline_at) WHERE low_credit_deadline_at IS NOT NULL AND low_credit_email_sent_at IS NULL AND low_credit_email_rejected_at IS NULL;

CREATE INDEX calls_number ON calls(to_number, created_at);

CREATE INDEX calls_status ON calls(status, created_at);

CREATE INDEX calls_usage ON calls(telnyx_call_control_id, billed_seconds) WHERE telnyx_call_control_id IS NOT NULL;

CREATE INDEX calls_zdr_pending ON calls(ended_at) WHERE zdr = 1 AND purged_at IS NULL;

CREATE INDEX email_unsubscribe_tokens_account ON email_unsubscribe_tokens(account_id);

CREATE INDEX ledger_account ON ledger(account_id, created_at);

CREATE INDEX ledger_account_amount ON ledger (account_id, amount_cents);

CREATE INDEX ledger_kind ON ledger(kind, created_at);

CREATE INDEX meta_conversions_status ON meta_conversions(status, event_at);

CREATE INDEX numbers_account ON numbers(account_id, status);

CREATE INDEX numbers_due ON numbers(paid_through) WHERE status = 'active' AND included = 0;

CREATE UNIQUE INDEX numbers_held ON numbers(phone_number) WHERE status IN ('pending', 'active');

CREATE UNIQUE INDEX numbers_included ON numbers(account_id) WHERE included = 1 AND status IN ('pending', 'active');

CREATE UNIQUE INDEX numbers_one_pending ON numbers(account_id, country) WHERE status = 'pending';

CREATE INDEX numbers_pending ON numbers(created_at) WHERE status = 'pending';

CREATE INDEX numbers_shared ON numbers(country) WHERE shared = 1 AND status = 'active';

CREATE UNIQUE INDEX outreach_name ON outreach(name, kind);

CREATE INDEX outreach_status ON outreach(status, updated_at);

CREATE INDEX reddit_conversions_status ON reddit_conversions(status, event_at);

CREATE INDEX reddit_visits_account ON reddit_visits(account_id, visited_at);

CREATE INDEX reddit_visits_click ON reddit_visits(rdt_cid);

CREATE INDEX reloads_account ON reloads (account_id);

CREATE INDEX scheduled_calls_account ON scheduled_calls(account_id, call_at);

CREATE INDEX scheduled_calls_due ON scheduled_calls(status, call_at);

CREATE UNIQUE INDEX scheduled_calls_idempotency ON scheduled_calls(account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX sms_arrivals ON sms_messages(inbox_id, seq);

CREATE INDEX sms_consent_events_program ON sms_consent_events(account_id, program, id DESC);

CREATE INDEX sms_conversation ON sms_messages(inbox_id, peer, seq);

CREATE INDEX sms_history ON sms_messages(inbox_id, peer, created_at DESC, seq DESC);

CREATE INDEX sms_mcp_consent ON sms_mcp_grants(consent_id);

CREATE INDEX sms_outbound ON sms_messages(inbox_id, created_at) WHERE request_id IS NOT NULL;

CREATE INDEX sms_recent ON sms_threads(inbox_id, last_at DESC, last_seq DESC);

CREATE INDEX subscribers_status ON subscribers(status);

CREATE INDEX subscribers_token ON subscribers(token);

CREATE INDEX topup_bonus_grants_unemailed ON topup_bonus_grants(emailed_at) WHERE emailed_at IS NULL;

CREATE INDEX verified_numbers_account ON verified_numbers(account_id, created_at);

CREATE UNIQUE INDEX verified_numbers_verified ON verified_numbers(phone_number) WHERE status = 'verified';

CREATE INDEX webhook_mcp_account ON webhook_mcp_grants(account_id);

-- Foreign keys added after all tables exist.

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_reddit_last_visit_id_fkey" FOREIGN KEY ("reddit_last_visit_id") REFERENCES "reddit_visits" ("id");

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_reddit_first_visit_id_fkey" FOREIGN KEY ("reddit_first_visit_id") REFERENCES "reddit_visits" ("id");

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user" ("id");

ALTER TABLE "call_questions" ADD CONSTRAINT "call_questions_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls" ("id");

ALTER TABLE "call_webhook_deliveries" ADD CONSTRAINT "call_webhook_deliveries_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls" ("id") ON DELETE CASCADE;

ALTER TABLE "call_webhook_deliveries" ADD CONSTRAINT "call_webhook_deliveries_webhook_id_fkey" FOREIGN KEY ("webhook_id") REFERENCES "call_webhooks" ("id") ON DELETE CASCADE;

ALTER TABLE "call_webhooks" ADD CONSTRAINT "call_webhooks_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE;

ALTER TABLE "calls" ADD CONSTRAINT "calls_callback_for_fkey" FOREIGN KEY ("callback_for") REFERENCES "calls" ("id");

ALTER TABLE "calls" ADD CONSTRAINT "calls_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "drip_sends" ADD CONSTRAINT "drip_sends_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "email_unsubscribe_tokens" ADD CONSTRAINT "email_unsubscribe_tokens_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE;

ALTER TABLE "key_resets" ADD CONSTRAINT "key_resets_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "ledger" ADD CONSTRAINT "ledger_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "meta_conversions" ADD CONSTRAINT "meta_conversions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "numbers" ADD CONSTRAINT "numbers_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "payment_notices" ADD CONSTRAINT "payment_notices_ledger_id_fkey" FOREIGN KEY ("ledger_id") REFERENCES "ledger" ("id");

ALTER TABLE "profiles" ADD CONSTRAINT "profiles_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "reddit_conversions" ADD CONSTRAINT "reddit_conversions_visit_id_fkey" FOREIGN KEY ("visit_id") REFERENCES "reddit_visits" ("id");

ALTER TABLE "reddit_conversions" ADD CONSTRAINT "reddit_conversions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "reddit_visits" ADD CONSTRAINT "reddit_visits_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "reloads" ADD CONSTRAINT "reloads_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "scheduled_calls" ADD CONSTRAINT "scheduled_calls_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "calls" ("id");

ALTER TABLE "scheduled_calls" ADD CONSTRAINT "scheduled_calls_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "signup_notices" ADD CONSTRAINT "signup_notices_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "sms_consent_events" ADD CONSTRAINT "sms_consent_events_verified_number_id_fkey" FOREIGN KEY ("verified_number_id") REFERENCES "verified_numbers" ("id") ON DELETE SET NULL;

ALTER TABLE "sms_consent_events" ADD CONSTRAINT "sms_consent_events_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "sms_inboxes" ADD CONSTRAINT "sms_inboxes_number_id_fkey" FOREIGN KEY ("number_id") REFERENCES "numbers" ("id") ON DELETE CASCADE;

ALTER TABLE "sms_mcp_grants" ADD CONSTRAINT "sms_mcp_grants_consent_id_fkey" FOREIGN KEY ("consent_id") REFERENCES "oauthConsent" ("id") ON DELETE CASCADE;

ALTER TABLE "sms_mcp_grants" ADD CONSTRAINT "sms_mcp_grants_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "sms_inboxes" ("id") ON DELETE CASCADE;

ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "sms_inboxes" ("id") ON DELETE CASCADE;

ALTER TABLE "sms_threads" ADD CONSTRAINT "sms_threads_inbox_id_fkey" FOREIGN KEY ("inbox_id") REFERENCES "sms_inboxes" ("id") ON DELETE CASCADE;

ALTER TABLE "supporters" ADD CONSTRAINT "supporters_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "topup_bonus_grants" ADD CONSTRAINT "topup_bonus_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "topup_bonus_grants" ADD CONSTRAINT "topup_bonus_grants_payment_ledger_id_fkey" FOREIGN KEY ("payment_ledger_id") REFERENCES "ledger" ("id");

ALTER TABLE "topup_bonuses" ADD CONSTRAINT "topup_bonuses_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "topups" ADD CONSTRAINT "topups_reddit_visit_id_fkey" FOREIGN KEY ("reddit_visit_id") REFERENCES "reddit_visits" ("id");

ALTER TABLE "topups" ADD CONSTRAINT "topups_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "verified_numbers" ADD CONSTRAINT "verified_numbers_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id");

ALTER TABLE "webhook_mcp_grants" ADD CONSTRAINT "webhook_mcp_grants_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts" ("id") ON DELETE CASCADE;

ALTER TABLE "webhook_mcp_grants" ADD CONSTRAINT "webhook_mcp_grants_consent_id_fkey" FOREIGN KEY ("consent_id") REFERENCES "oauthConsent" ("id") ON DELETE CASCADE;

-- Postgres trigger functions mirroring the SQLite triggers in migrations 0065, 0067 and 0069.

CREATE OR REPLACE FUNCTION call_webhook_created_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status, occurred_at)
  SELECT w.id, NEW.id, t.value, NEW.direction, NEW.status, NEW.created_at
  FROM call_webhooks w
  CROSS JOIN LATERAL jsonb_array_elements_text(w.events::jsonb) AS t(value)
  WHERE w.account_id = NEW.account_id AND t.value = 'call.created';
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_created AFTER INSERT ON calls FOR EACH ROW EXECUTE FUNCTION call_webhook_created_fn();

CREATE OR REPLACE FUNCTION call_webhook_status_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status)
  SELECT w.id, NEW.id, t.value, NEW.direction, NEW.status
  FROM call_webhooks w
  CROSS JOIN LATERAL jsonb_array_elements_text(w.events::jsonb) AS t(value)
  WHERE w.account_id = NEW.account_id
    AND t.value = 'call.' || CASE WHEN NEW.status = 'in_progress' THEN 'answered' ELSE NEW.status END;
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_status AFTER UPDATE OF status ON calls FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION call_webhook_status_fn();

CREATE OR REPLACE FUNCTION call_webhook_outcome_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status)
  SELECT w.id, NEW.id, t.value, NEW.direction, NEW.status
  FROM call_webhooks w
  CROSS JOIN LATERAL jsonb_array_elements_text(w.events::jsonb) AS t(value)
  WHERE w.account_id = NEW.account_id AND t.value = 'call.outcome_ready';
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_outcome AFTER UPDATE OF outcome ON calls FOR EACH ROW
  WHEN (OLD.outcome IS NULL AND NEW.outcome IS NOT NULL) EXECUTE FUNCTION call_webhook_outcome_fn();

CREATE OR REPLACE FUNCTION call_webhook_question_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO call_webhook_deliveries (webhook_id, call_id, event, direction, status, question_id, occurred_at)
  SELECT w.id, c.id, t.value, c.direction, c.status, NEW.id, NEW.asked_at
  FROM calls c
  JOIN call_webhooks w ON w.account_id = c.account_id
  CROSS JOIN LATERAL jsonb_array_elements_text(w.events::jsonb) AS t(value)
  WHERE c.id = NEW.call_id AND t.value = 'call.question';
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_question AFTER INSERT ON call_questions FOR EACH ROW EXECUTE FUNCTION call_webhook_question_fn();

CREATE OR REPLACE FUNCTION call_webhook_unsubscribed_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM call_webhook_deliveries
  WHERE webhook_id = NEW.id
    AND event NOT IN (SELECT jsonb_array_elements_text(NEW.events::jsonb));
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_unsubscribed AFTER UPDATE OF events ON call_webhooks FOR EACH ROW EXECUTE FUNCTION call_webhook_unsubscribed_fn();

CREATE OR REPLACE FUNCTION call_webhook_forgotten_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM call_webhook_deliveries WHERE call_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER call_webhook_forgotten AFTER UPDATE OF account_id, delete_requested_at, purged_at ON calls FOR EACH ROW
  WHEN (OLD.account_id IS DISTINCT FROM NEW.account_id OR NEW.delete_requested_at IS NOT NULL OR NEW.purged_at IS NOT NULL)
  EXECUTE FUNCTION call_webhook_forgotten_fn();

CREATE OR REPLACE FUNCTION sms_thread_message_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sms_threads AS t (inbox_id, peer, last_seq, last_at, blocked, preference_at)
  VALUES(NEW.inbox_id, NEW.peer, NEW.seq, NEW.created_at, COALESCE(NEW.opt_out, 0),
    CASE WHEN NEW.opt_out IS NULL THEN 0 ELSE NEW.created_at END)
  ON CONFLICT (inbox_id, peer) DO UPDATE SET
    last_seq = CASE WHEN excluded.last_at >= t.last_at THEN excluded.last_seq ELSE t.last_seq END,
    last_at = GREATEST(t.last_at, excluded.last_at),
    blocked = CASE WHEN (excluded.preference_at, excluded.blocked) > (t.preference_at, t.blocked)
                   THEN excluded.blocked ELSE t.blocked END,
    preference_at = GREATEST(t.preference_at, excluded.preference_at);
  RETURN NEW;
END $$;
CREATE TRIGGER sms_thread_message AFTER INSERT ON sms_messages FOR EACH ROW EXECUTE FUNCTION sms_thread_message_fn();

CREATE OR REPLACE FUNCTION sms_number_changed_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM sms_inboxes WHERE number_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER sms_number_changed AFTER UPDATE OF status, shared, included, account_id, phone_number, country, number_type ON numbers FOR EACH ROW
  WHEN (NEW.status <> 'active' OR NEW.shared <> 0 OR NEW.country <> 'US' OR NEW.number_type <> 'local'
    OR OLD.account_id <> NEW.account_id OR OLD.phone_number <> NEW.phone_number)
  EXECUTE FUNCTION sms_number_changed_fn();

CREATE OR REPLACE FUNCTION sms_resume_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sms_inboxes SET enabled_at = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
    WHERE number_id IN (SELECT id FROM numbers WHERE account_id = NEW.id AND status = 'active');
  RETURN NEW;
END $$;
CREATE TRIGGER sms_resume AFTER UPDATE OF zdr ON accounts FOR EACH ROW
  WHEN (OLD.zdr = 1 AND NEW.zdr = 0) EXECUTE FUNCTION sms_resume_fn();
