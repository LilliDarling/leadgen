#!/usr/bin/env bash
# One-time (and safe to rerun) setup: D1 database, migrations, deploy, secrets.
#   1. npx wrangler login
#   2. cp .dev.vars.example .dev.vars   and fill in the keys
#   3. npm run setup
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }
wr() { npx --no-install wrangler "$@"; }

say "Checking Cloudflare login"
wr whoami 2>&1 | grep -q "You are logged in" || die "not logged in: run 'npx wrangler login' first"

say "Reading .dev.vars"
[[ -f .dev.vars ]] || { cp .dev.vars.example .dev.vars; die "created .dev.vars from the example: fill in the keys, then rerun"; }
get() { grep -E "^$1=" .dev.vars | tail -1 | cut -d= -f2- || true; }

for k in WEBHOOK_SECRET MARK_SECRET; do
  if [[ -z "$(get "$k")" ]]; then
    secret="$(openssl rand -hex 24)"
    if grep -qE "^$k=" .dev.vars; then sed -i.bak "s/^$k=.*/$k=$secret/" .dev.vars && rm -f .dev.vars.bak
    else echo "$k=$secret" >> .dev.vars; fi
    echo "generated $k and saved it in .dev.vars"
  fi
done
missing=()
for k in APIFY_TOKEN SMARTLEAD_API_KEY SMARTLEAD_CAMPAIGN_ID; do [[ -n "$(get "$k")" ]] || missing+=("$k"); done
(( ${#missing[@]} == 0 )) || die "fill these in .dev.vars: ${missing[*]}"
[[ -n "$(get GROQ_API_KEY)" ]] || echo "note: no GROQ_API_KEY, so all AI calls will use Workers AI"
[[ -n "$(get DISCORD_WEBHOOK_URL)" ]] || echo "note: no DISCORD_WEBHOOK_URL, so there is no lane 1 digest and hot/warm replies are only logged"

say "D1 database"
db_id="$(wr d1 list --json 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const db = JSON.parse(s).find(d => d.name === "leadgen"); process.stdout.write(db ? db.uuid : "");
  });')"
if [[ -z "$db_id" ]]; then
  wr d1 create leadgen >/dev/null
  db_id="$(wr d1 list --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).find(d=>d.name==="leadgen").uuid))')"
  echo "created leadgen ($db_id)"
else
  echo "found leadgen ($db_id)"
fi
sed -i.bak -E "s/^database_id = \".*\"/database_id = \"$db_id\"/" wrangler.toml && rm -f wrangler.toml.bak

say "Applying migrations"
CI=1 wr d1 migrations apply leadgen --remote

say "Deploying"
deploy_out="$(wr deploy 2>&1)" || { echo "$deploy_out"; die "deploy failed"; }
echo "$deploy_out" | tail -6
url="$(echo "$deploy_out" | grep -oE 'https://[a-zA-Z0-9.-]+\.workers\.dev' | head -1 || true)"

say "Uploading secrets"
DEPLOY_URL="$url" node -e '
  const fs = require("fs");
  const keep = ["APIFY_TOKEN","GROQ_API_KEY","SMARTLEAD_API_KEY","SMARTLEAD_CAMPAIGN_ID","WEBHOOK_SECRET","MARK_SECRET","DISCORD_WEBHOOK_URL","REQUIRE_APPROVAL","FIT_THRESHOLD","PUBLIC_URL","SMARTLEAD_SIGNING_SECRET"];
  const out = {};
  for (const line of fs.readFileSync(".dev.vars", "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && keep.includes(m[1]) && m[2].trim()) out[m[1]] = m[2].trim();
  }
  out.REQUIRE_APPROVAL ??= "true";
  if (!out.PUBLIC_URL && process.env.DEPLOY_URL) out.PUBLIC_URL = process.env.DEPLOY_URL;
  fs.writeFileSync(".secrets.tmp.json", JSON.stringify(out));
'
trap 'rm -f .secrets.tmp.json' EXIT
wr secret bulk .secrets.tmp.json

say "Checks"
grep -q 'CHANGE_ME' wrangler.toml && echo "todo: set CONTACT_ACTOR and VERIFY_ACTOR in wrangler.toml, then 'npm run deploy'"
src="$(wr d1 execute leadgen --remote --json --command "select apify_actor from sources where id = 'contract-jobs'" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s)[0].results[0].apify_actor)}catch{}})')"
[[ "$src" == CHANGE_ME* ]] && echo "todo: npx wrangler d1 execute leadgen --remote --command \"update sources set apify_actor = 'user~actor' where id = 'contract-jobs'\""

ws="$(get WEBHOOK_SECRET)"
say "Done. Webhook URLs (contain the secret, so keep them private):"
echo "  Apify (Run succeeded), one per Actor, with source = x | reddit | yc | contract-jobs:"
echo "                          ${url:-https://<worker>}/ingest?source=<source>&secret=$ws"
echo "  Smartlead (EMAIL_SENT, EMAIL_REPLY, EMAIL_BOUNCE, LEAD_UNSUBSCRIBED):"
echo "                          ${url:-https://<worker>}/replies?secret=$ws"
echo "  Run a tick now:         curl -X POST '${url:-https://<worker>}/run?secret=$ws'"
echo "  Run the daily jobs now: curl -X POST '${url:-https://<worker>}/run?daily=1&secret=$ws'"
