/**
 * Lane 1 mapper for xquik/x-tweet-scraper.
 *
 * Field names are from the Actor's README (not yet checked against a real run):
 * text, url, id, createdAt ("Tue Mar 21 20:50:14 +0000 2006"), author.username.
 * The "flat" output preset uses tweetUrl / authorUsername instead, and
 * fieldStyle "snake_case" uses author_username; all three are read.
 */
import { clip, clipText, pick, skipReason, toIso, type LeadInput, type Mapper } from './util';

export const map: Mapper = (item) => {
  const text = pick(item, 'text', 'fullText', 'full_text');
  const handle = pick(item, 'author.username', 'authorUsername', 'author_username', 'author.userName', 'user.screen_name')?.replace(/^@/, '');
  const id = pick(item, 'id', 'tweetId', 'tweet_id');
  const url = pick(item, 'url', 'tweetUrl', 'tweet_url', 'twitterUrl') ?? (handle && id ? `https://x.com/${handle}/status/${id}` : null);
  if (!text || !handle || !url) return null;
  if (/^RT @/.test(text) || item.isRetweet === true || item.is_retweet === true) return null;
  if (skipReason(text)) return null;

  const lead: LeadInput = {
    platform: 'x',
    signal_type: 'need_dev_post',
    author_handle: handle,
    contact_name: clip(pick(item, 'author.name', 'authorName', 'author_name'), 200),
    post_url: url.replace('://twitter.com/', '://x.com/'),
    post_text: clipText(text, 3000),
    job_posted_at: toIso(pick(item, 'createdAt', 'created_at')),
  };
  return lead;
};
