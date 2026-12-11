/**
 * Lane 1 mapper for ownscraper/reddit-scraper.
 *
 * Field names are from the Actor's README (not yet checked against a real run):
 * type ('post' | 'comment'), id, url (permalink), title, text (body), subreddit,
 * author, createdAt (ISO). Only posts are used: run it with includeComments false.
 */
import { clip, clipText, pick, skipReason, toIso, type LeadInput, type Mapper } from './util';

export const map: Mapper = (item) => {
  if (pick(item, 'type') === 'comment') return null;
  const title = pick(item, 'title') ?? '';
  const body = pick(item, 'text', 'body', 'selftext') ?? '';
  const author = pick(item, 'author', 'username')?.replace(/^\/?u\//, '');
  const url = pick(item, 'url', 'permalink', 'postUrl');
  if (!author || author === '[deleted]' || !url || !(title || body)) return null;
  const text = [title, body].filter(Boolean).join('\n\n');
  if (skipReason(text)) return null;

  const subreddit = pick(item, 'subreddit');
  const lead: LeadInput = {
    platform: 'reddit',
    signal_type: 'need_dev_post',
    author_handle: author,
    post_url: url.startsWith('/') ? `https://www.reddit.com${url}` : url,
    post_text: clipText(subreddit ? `r/${subreddit.replace(/^r\//, '')}: ${text}` : text, 3000),
    job_title: clip(title, 200),
    job_posted_at: toIso(pick(item, 'createdAt', 'created_utc', 'created')),
  };
  return lead;
};
