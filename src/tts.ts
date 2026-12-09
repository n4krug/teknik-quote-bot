import { createHash, randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { config } from './config';

// Microsoft's current Read Aloud endpoint. The old
// speech.platform.bing.com/.../edge/v1 URL was retired in October 2026 and now
// answers the WebSocket handshake with 403, which the pinned edge-tts-universal
// release still uses (and then hangs on, instead of reporting the failure).
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const SEC_MS_GEC_VERSION = '1-143.0.3650.75';
const WSS_URL = `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}`;

const WIN_EPOCH = 11644473600;
const S_TO_NS = 1e9;
const CHROMIUM_VERSION = '143';
// Escaping can expand a character up to 6x, so keep plain-text chunks small
// enough that the resulting SSML stays under the service's 4096-byte limit.
const MAX_TEXT_BYTES = 600;
const SYNTHESIS_TIMEOUT_MS = 15_000;

const WSS_HEADERS = {
  'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_VERSION}.0.0.0`,
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Accept-Language': 'en-US,en;q=0.9',
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  'Sec-WebSocket-Version': '13',
};

function secMsGec(): string {
  let ticks = Date.now() / 1e3 + WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= S_TO_NS / 100;

  return createHash('sha256')
    .update(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, 'ascii')
    .digest('hex')
    .toUpperCase();
}

function connectId(): string {
  return randomUUID().replace(/-/g, '');
}

function timestamp(): string {
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
}

function voiceName(shortName: string): string {
  const match = /^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/.exec(shortName);
  return match
    ? `Microsoft Server Speech Text to Speech Voice (${match[1]}-${match[2]}, ${match[3]})`
    : shortName;
}

function escapeXml(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function splitText(text: string): string[] {
  const chunks: string[] = [];
  let current = '';

  const append = (piece: string): void => {
    if (current && Buffer.byteLength(current + piece, 'utf8') > MAX_TEXT_BYTES) {
      chunks.push(current.trim());
      current = '';
    }
    current += piece;
  };

  for (const token of text.split(/(\s+)/)) {
    if (!token) continue;
    if (Buffer.byteLength(token, 'utf8') > MAX_TEXT_BYTES) {
      for (const char of token) append(char);
    } else {
      append(token);
    }
  }

  if (current.trim()) chunks.push(current.trim());
  return chunks.filter((chunk) => chunk.length > 0);
}

function ssml(escapedText: string): string {
  const voice = escapeXml(voiceName(config.ttsVoice));
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='+0Hz' rate='${config.ttsRate}' volume='+0%'>${escapedText}</prosody></voice></speak>`;
}

function headersOf(message: string): Record<string, string> {
  const headers: Record<string, string> = {};

  for (const line of message.split('\r\n')) {
    const [key, value] = line.split(':', 2);
    if (key && value) headers[key] = value.trim();
  }

  return headers;
}

function synthesizeChunk(text: string): Promise<Buffer> {
  const url = `${WSS_URL}&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connectId()}`;
  const ws = new WebSocket(url, {
    headers: { ...WSS_HEADERS, Cookie: `muid=${randomBytes(16).toString('hex').toUpperCase()};` },
    handshakeTimeout: SYNTHESIS_TIMEOUT_MS,
  });
  const chunks: Buffer[] = [];
  let settled = false;

  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Leave the error listener in place: closing a still-connecting socket
      // emits a late error, which must not become an unhandled 'error' event.
      ws.close();

      if (error) reject(error);
      else if (chunks.length === 0) reject(new Error('No audio was received from the speech service.'));
      else resolve(Buffer.concat(chunks));
    };

    const timer = setTimeout(() => finish(new Error('Speech synthesis timed out.')), SYNTHESIS_TIMEOUT_MS);

    ws.on('open', () => {
      ws.send(
        `X-Timestamp:${timestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`,
      );
      ws.send(
        `X-RequestId:${connectId()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp()}Z\r\nPath:ssml\r\n\r\n${ssml(escapeXml(text))}`,
      );
    });

    ws.on('message', (data, isBinary) => {
      const frame = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);

      if (!isBinary) {
        if (headersOf(frame.toString('utf8')).Path === 'turn.end') finish();
        return;
      }

      if (frame.length < 2) return;
      const headerLength = frame.readUInt16BE(0);
      if (headerLength + 2 > frame.length) return;

      const headers = headersOf(frame.subarray(2, 2 + headerLength).toString('utf8'));
      if (headers.Path === 'audio' && headers['Content-Type'] === 'audio/mpeg') {
        chunks.push(frame.subarray(2 + headerLength));
      }
    });

    ws.on('error', (error) => finish(error));
    ws.on('close', () => finish());
  });
}

export async function synthesize(text: string): Promise<Buffer> {
  if (!/^[+-]\d+%$/.test(config.ttsRate)) {
    throw new Error(`Invalid TTS_RATE "${config.ttsRate}", expected something like +0% or -10%.`);
  }

  const chunks = splitText(text);
  if (chunks.length === 0) throw new Error('No text to synthesise.');

  const audio: Buffer[] = [];
  for (const chunk of chunks) {
    audio.push(await synthesizeChunk(chunk));
  }

  return Buffer.concat(audio);
}
