export interface Env {
  DB: D1Database;
  AI: Ai;

  // secrets
  APIFY_TOKEN: string;
  GROQ_API_KEY?: string;
  SMARTLEAD_API_KEY: string;
  SMARTLEAD_CAMPAIGN_ID: string;
  WEBHOOK_SECRET: string;
  MARK_SECRET?: string;
  DISCORD_WEBHOOK_URL?: string;
  REQUIRE_APPROVAL?: string;
  FIT_THRESHOLD?: string;
  SMARTLEAD_SIGNING_SECRET?: string;
  /** The Worker's public URL, for the /mark links in the digest. setup.sh fills it in. */
  PUBLIC_URL?: string;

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

/** Rows each stage handles per run. */
export const batchSize = (env: Env) => num(env.BATCH_SIZE, 10);

/** Lane 1 leads scoring below this are skipped. 0-100, default 60. */
export function fitThreshold(env: Env): number {
  const raw = env.FIT_THRESHOLD?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 60;
}
