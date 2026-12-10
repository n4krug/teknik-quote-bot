import { config } from './config';
import {
  quotableMessages,
  quotedName,
  withMentionNames,
  type QuoteMessage,
} from './quote-service';
import { fetchQuoteMessages } from './rest-quote';

const CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TOP = 10;
const MAX_TOP = 25;

export interface LeaderboardEntry {
  name: string;
  count: number;
}

export interface LeaderboardStats {
  /** Number of quotable messages that had a name after the dash. */
  total: number;
  entries: LeaderboardEntry[];
}

export interface Leaderboard extends LeaderboardStats {
  channelId: string;
  /** How many recent messages the leaderboard looked at. */
  window: number;
}

const cache = new Map<string, { expiresAt: number; value: Promise<Leaderboard> }>();

function clampTop(top: number): number {
  if (!Number.isFinite(top)) return DEFAULT_TOP;
  return Math.max(1, Math.min(MAX_TOP, Math.trunc(top)));
}

/** Count how often each person appears after the dash in quotable messages. */
export function countQuotedNames(messages: QuoteMessage[], top = DEFAULT_TOP): LeaderboardStats {
  const counts = new Map<string, LeaderboardEntry>();
  let total = 0;

  for (const message of quotableMessages(messages)) {
    const name = quotedName(withMentionNames(message));
    if (!name) continue;

    total += 1;
    const entry = counts.get(name.key);
    if (entry) entry.count += 1;
    else counts.set(name.key, { name: name.display, count: 1 });
  }

  const entries = [...counts.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'sv-SE'))
    .slice(0, clampTop(top));

  return { total, entries };
}

async function build(channelId: string, top: number): Promise<Leaderboard> {
  const messages = await fetchQuoteMessages(channelId);
  return {
    channelId,
    window: config.historyLimit,
    ...countQuotedNames(messages, top),
  };
}

/**
 * Fetch the leaderboard, reusing a short-lived in-memory result so loading the
 * web page does not re-read the whole channel history on every request.
 */
export function fetchLeaderboard(channelId: string, top = DEFAULT_TOP): Promise<Leaderboard> {
  const limit = clampTop(top);
  const key = `${channelId}:${limit}`;
  const cached = cache.get(key);

  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const value = build(channelId, limit);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });

  void value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });

  return value;
}
