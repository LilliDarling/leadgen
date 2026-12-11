/**
 * Lane 1: the monthly "Ask HN: Freelancer? Seeking freelancer? (Month YYYY)"
 * thread, through the free HN Algolia API (read-only, no Actor).
 *
 * The thread is posted by a regular user (jon_north in 2026), not whoishiring,
 * and occasionally someone posts a duplicate, so it is found by title: this
 * month's, with the most comments. Algolia's keyword search can't pick out
 * "SEEKING FREELANCER" comments reliably, so the thread's comments are fetched
 * and filtered here: top-level only, starting with "SEEKING FREELANCER".
 *
 * Checked against the live API on 2026-12-11 (thread 50716611).
 */
import type { Budget } from '../budget';
import { clip, clipText, htmlText, pick, skipReason, toIso, type LeadInput, type Mapper } from './util';

const API = 'https://hn.algolia.com/api/v1';
const TITLE = /^Ask HN: Freelancer\? Seeking freelancer\? \((\w+) (\d{4})\)$/i;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

interface Story {
  objectID: string;
  title?: string;
  num_comments?: number;
}

/** This month's thread id (UTC), or null if there isn't one yet. One outside call. */
export async function findThread(budget: Budget, now: Date, query = 'Seeking freelancer'): Promise<string | null> {
  const q = new URLSearchParams({
    query: `"${query}"`,
    tags: 'story',
    hitsPerPage: '20',
    attributesToRetrieve: 'title,num_comments,created_at',
    attributesToHighlight: '',
  });
  const res = await budget.fetch(`${API}/search_by_date?${q}`);
  if (!res.ok) throw new Error(`hn algolia story search: HTTP ${res.status}`);
  const { hits = [] } = (await res.json()) as { hits?: Story[] };
  const thisMonth = hits.filter((h) => {
    const m = TITLE.exec(h.title?.trim() ?? '');
    return m && MONTHS.indexOf(m[1].toLowerCase()) === now.getUTCMonth() && Number(m[2]) === now.getUTCFullYear();
  });
  thisMonth.sort((a, b) => (b.num_comments ?? 0) - (a.num_comments ?? 0));
  return thisMonth[0]?.objectID ?? null;
}

/** The thread's top-level comments. One outside call; Algolia returns at most 1000. */
export async function threadComments(budget: Budget, storyId: string): Promise<Record<string, unknown>[]> {
  const q = new URLSearchParams({
    tags: `comment,story_${storyId}`,
    hitsPerPage: '1000',
    attributesToRetrieve: 'author,comment_text,parent_id,story_id,created_at',
    attributesToHighlight: '',
  });
  const res = await budget.fetch(`${API}/search?${q}`);
  if (!res.ok) throw new Error(`hn algolia comments: HTTP ${res.status}`);
  const { hits = [] } = (await res.json()) as { hits?: Record<string, unknown>[] };
  return hits.filter((h) => String(h.parent_id) === String(storyId));
}

export const map: Mapper = (item) => {
  const html = pick(item, 'comment_text');
  const author = pick(item, 'author');
  const id = pick(item, 'objectID', 'id');
  if (!html || !author || !id) return null;
  const text = htmlText(html);
  if (!/^SEEKING FREELANCER\b/i.test(text)) return null; // includes SEEKING WORK
  if (skipReason(text)) return null;

  // First line is usually "SEEKING FREELANCER | Location | Remote | Stack".
  const header = text.split('\n')[0].split('|').map((p) => p.trim());
  const lead: LeadInput = {
    platform: 'hn',
    signal_type: 'need_dev_post',
    author_handle: author,
    post_url: `https://news.ycombinator.com/item?id=${id}`,
    post_text: clipText(text, 3000),
    job_title: clip(header.slice(1).join(' | '), 200),
    location: clip(header[1], 200),
    job_posted_at: toIso(pick(item, 'created_at')),
  };
  return lead;
};
