/**
 * Secrets set with `wrangler secret put` (and .dev.vars locally). They are not in
 * wrangler.jsonc, so `wrangler types` cannot see them in CI; this is their contract.
 */
interface Env {
  /** Request-scoped Postgres adapter for the cache-enabled Hyperdrive binding (safe public reads). */
  DB_CACHED?: D1Database;
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
  OPENAI_API_KEY: string;
  /** Optional GA4 Measurement Protocol API secret (the call4me web stream). Unset disables server-side GA events. */
  GA_API_SECRET?: string;
  /** Optional Conversions API access token for META_PIXEL_ID (Events Manager → Settings). Unset disables server-side Meta events. */
  META_CAPI_TOKEN?: string;
  /** Public Reddit Pixel id. Unset disables the browser Pixel. */
  REDDIT_PIXEL_ID?: string;
  /** Reddit Events Manager conversion access token. Unset keeps CAPI events queued and auditable. */
  REDDIT_CAPI_TOKEN?: string;
  /** Temporary Events Manager test id. Remove after verification so events become production events. */
  REDDIT_TEST_ID?: string;
  TELNYX_API_KEY: string;
  /** Base64 Ed25519 public key from the Telnyx portal (API keys → public key), for webhook signatures. */
  TELNYX_PUBLIC_KEY: string;
  /** The Call Control application id: numbers are attached to it and calls are placed through it. */
  TELNYX_CONNECTION_ID: string;
  /** Random secret for signing media stream URLs. The site and the voice Worker share it. */
  STREAM_SECRET: string;
  /** Voice Worker only: the bundle hash it was deployed from (scripts/deploy-voice.sh). */
  VOICE_BUILD?: string;
  /** Voice Worker only: hash of the site-facing session interface it serves (scripts/voice-contract.sh). */
  VOICE_CONTRACT?: string;
  /** Voice Worker, staging only: a voice session's length to plan rollovers around, in place of GPT-Live's (session.ts maybeRollLive). Unset in production. */
  VOICE_SESSION_SECONDS?: string;
  /** Voice Worker, staging only: the bearer token a test resets a call's session with, as Cloudflare resets one over its CPU limit (worker.ts /voice/reset). Unset in production, where the route doesn't exist. */
  SESSION_RESET_SECRET?: string;
  /** The bearer token scripts sign an account's add-credits link with (routes/public.tsx /ops/add-link, npm run bonus). Unset: the route doesn't exist. */
  OPS_SECRET?: string;
  BETTER_AUTH_SECRET: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  X_CLIENT_ID?: string;
  X_CLIENT_SECRET?: string;
  /** Outbound email (the drip) over SMTP, same Fastmail setup as skillbay. */
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER: string;
  SMTP_PASS: string;
  /** e.g. "Nick K <me@call4.me>" */
  EMAIL_FROM: string;
  /** Ed25519 private JWK (JSON) whose public half is served at /.well-known/http-message-signatures-directory. */
  WEB_BOT_AUTH_KEY?: string;
  /** x402 (GET /api, credits in USDC): CAIP-2 network ("eip155:8453" Base mainnet, default; "eip155:84532" Base Sepolia, default with a Stripe test key). */
  X402_NETWORK?: string;
  /** x402: facilitator base URL; defaults to the CDP facilitator when CDP keys exist, else PayAI (mainnet) or x402.org (Sepolia). */
  X402_FACILITATOR_URL?: string;
  /** Coinbase Developer Platform secret API key id and secret, for the CDP facilitator. */
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  /** x402: override for the payTo address. Unset means the Stripe crypto deposit address the worker mints and caches. */
  X402_PAY_TO?: string;
  /** Blog supporter subscription, US cents per month (default 500). Read once: the Stripe price is created on first use and cached. */
  SUPPORTER_PRICE_CENTS?: string;
  /** Comma-separated emails of call4me accounts that may use /admin/blog (newsletter sends, comment moderation) and read paid posts. Unset: nobody. */
  ADMIN_EMAILS?: string;
  /** Approved 10DLC campaign every eligible US local number is assigned to (services/text-provisioning.ts). Unset skips provisioning. */
  TEXT_CAMPAIGN_ID?: string;
  /** First Orion Business Registration API credentials (services/first-orion.ts). Unset skips the 15-minute sync. */
  FIRST_ORION_API_KEY?: string;
  FIRST_ORION_SECRET_KEY?: string;
  /** First Orion business id (Skeptrune LLC); set in wrangler.jsonc vars. */
  FIRST_ORION_BUSINESS_ID?: string;
  /** Comma-separated extra E.164 numbers that are ours but not in D1 numbers (staging numbers and the 737 business line). */
  FIRST_ORION_EXTRA_NUMBERS?: string;
}
