export interface Env {
  DB: D1Database;
  AI: Ai;
  NOTIFY?: SendEmail;

  // secrets
  APIFY_TOKEN: string;
  GROQ_API_KEY?: string;
  SMARTLEAD_API_KEY: string;
  SMARTLEAD_CAMPAIGN_ID: string;
  WEBHOOK_SECRET: string;
  REQUIRE_APPROVAL?: string;
  NOTIFY_EMAIL?: string;
  NOTIFY_FROM?: string;
  SMARTLEAD_SIGNING_SECRET?: string;

  // vars
  BATCH_SIZE?: string;
  CONTACT_ACTOR: string;
  CONTACT_ACTOR_INPUT?: string;
  VERIFY_ACTOR: string;
  VERIFY_ACTOR_INPUT?: string;
  ALLOW_RISKY_EMAILS?: string;
  GROQ_MODEL?: string;
  WORKERS_AI_MODEL?: string;
  OPENER_VARIANTS?: string;
  MAX_BOUNCE_PCT?: string;
}

/** Anything but an explicit "false" keeps approval on: the safe default. */
export const requireApproval = (env: Env) => (env.REQUIRE_APPROVAL ?? 'true').trim().toLowerCase() !== 'false';
export const isTrue = (v: string | undefined) => (v ?? '').trim().toLowerCase() === 'true';
export const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
