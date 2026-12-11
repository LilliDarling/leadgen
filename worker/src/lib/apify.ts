import type { Budget } from './budget';

const API = 'https://api.apify.com/v2';

/** Actor ids can be written 'user/name' in the console; the API wants 'user~name'. */
const actorPath = (actor: string) => encodeURIComponent(actor.replace('/', '~'));

/** All items of a dataset (one call; Apify returns up to `limit` items). */
export async function datasetItems(budget: Budget, token: string, datasetId: string, limit = 1000): Promise<unknown[]> {
  const url = `${API}/datasets/${encodeURIComponent(datasetId)}/items?clean=true&format=json&limit=${limit}`;
  const res = await budget.fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`apify dataset ${datasetId}: HTTP ${res.status} ${await snippet(res)}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error(`apify dataset ${datasetId}: expected an array`);
  return body;
}

/**
 * Run an Actor and wait for its dataset items (one call). Apify waits at most
 * 300 s; `timeoutSecs` stops the run sooner so a slow Actor can't hold up the tick.
 */
export async function runSync(
  budget: Budget,
  token: string,
  actor: string,
  input: unknown,
  timeoutSecs = 120,
): Promise<unknown[]> {
  const url = `${API}/acts/${actorPath(actor)}/run-sync-get-dataset-items?timeout=${timeoutSecs}&clean=true&format=json`;
  const res = await budget.fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`apify ${actor}: HTTP ${res.status} ${await snippet(res)}`);
  const body = await res.json();
  return Array.isArray(body) ? body : [];
}

/**
 * Fill a JSON input template like '{"domains":["{{domain}}"]}'. Values are
 * JSON-escaped, so a quote in a company name can't break the JSON.
 */
export function fillTemplate(template: string, vars: Record<string, string | null | undefined>): unknown {
  const filled = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => JSON.stringify(vars[key] ?? '').slice(1, -1));
  return JSON.parse(filled);
}

async function snippet(res: Response) {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return '';
  }
}
