import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { playFile } from './audio';
import { config } from './config';
import { QUOTE_SEPARATOR, quotedName, withMentionNames, type QuoteMessage } from './quote-service';
import { fetchQuote } from './rest-quote';
import { synthesize } from './tts';

export interface SpokenQuote {
  content: string;
  text: string;
  dateLine: string | null;
  author: string;
  channelId: string;
  url: string;
}

interface PreparedQuote {
  quote: QuoteMessage;
  content: string;
  text: string;
  dateLine: string | null;
  audio: Buffer;
}

export interface RenderedQuote extends SpokenQuote {
  audio: Buffer;
}

let queue: Promise<unknown> = Promise.resolve();
let prepared: Promise<PreparedQuote> | undefined;
let preparedChannelId: string | undefined;

function spokenFrom(
  content: string,
  createdAt: Date,
): { text: string; dateLine: string | null } {
  const name = quotedName(content);
  if (!name) return { text: content, dateLine: null };

  const dateLine = `Den ${createdAt.getDay()}:e ${createdAt.toLocaleString('sv-se', { month: 'long' })} ${createdAt.getFullYear()}`;
  const quoteText = content.slice(0, content.lastIndexOf(QUOTE_SEPARATOR)).trim();
  const text = `${name.display} sa. ${quoteText}.`;

  return { text, dateLine };
}

export function spokenText(quote: QuoteMessage): { text: string; dateLine: string | null } {
  return spokenFrom(withMentionNames(quote), quote.createdAt);
}

async function prepare(channelId: string): Promise<PreparedQuote> {
  const quote = await fetchQuote(channelId);

  if (!quote) {
    throw new Error('No quotable messages found in that channel.');
  }

  const content = withMentionNames(quote);
  const { text, dateLine } = spokenFrom(content, quote.createdAt);

  return { quote, content, text, dateLine, audio: await synthesize(text) };
}

export function primeQuote(channelId = config.quoteChannelId): void {
  if (!channelId || prepared) return;

  const pending = prepare(channelId);
  prepared = pending;
  preparedChannelId = channelId;

  void pending.catch((error: unknown) => {
    if (prepared === pending) {
      prepared = undefined;
      preparedChannelId = undefined;
    }
    console.error('Could not prepare a quote:', error instanceof Error ? error.message : String(error));
  });
}

function toSpoken(item: PreparedQuote): SpokenQuote {
  return {
    content: item.content,
    text: item.text,
    dateLine: item.dateLine,
    author: item.quote.author.displayName,
    channelId: item.quote.channelId,
    url: item.quote.url,
  };
}

async function playAudio(audio: Buffer): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'quote-bot-'));

  try {
    const audioFilePath = path.join(dir, 'audio.mp3');
    await writeFile(audioFilePath, audio);
    await playFile(audioFilePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function takeQuote(channelId: string): Promise<RenderedQuote> {
  const pending = channelId === preparedChannelId ? prepared : undefined;

  if (pending) {
    prepared = undefined;
    preparedChannelId = undefined;
  }

  try {
    const item = pending ? await pending : await prepare(channelId);
    return { ...toSpoken(item), audio: item.audio };
  } finally {
    primeQuote();
  }
}

async function runSpeak(channelId: string): Promise<SpokenQuote> {
  const { audio, ...spoken } = await takeQuote(channelId);

  if (spoken.dateLine) console.log(spoken.dateLine);
  console.log(spoken.text);

  await playAudio(audio);
  return spoken;
}

export function speakQuote(channelId: string): Promise<SpokenQuote> {
  const spoken = queue.then(() => runSpeak(channelId));
  queue = spoken.catch(() => undefined);
  return spoken;
}
