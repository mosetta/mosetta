import { NatsProtocolError, NatsValidationError } from './errors';

export interface INatsServerInfo {
  readonly server_id?: string;
  readonly version?: string;
  readonly headers?: boolean;
  readonly max_payload?: number;
  readonly jetstream?: boolean;
}

export interface INatsConnectPayload {
  readonly verbose: boolean;
  readonly pedantic: boolean;
  readonly headers: boolean;
  readonly no_responders: boolean;
  readonly protocol: number;
  readonly lang: string;
  readonly version: string;
  readonly name?: string;
  readonly auth_token?: string;
}

export interface INatsMessage {
  readonly subject: string;
  readonly sid: string;
  readonly reply?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
}

export type TNatsServerFrame = { readonly type: 'INFO'; readonly info: INatsServerInfo }
  | { readonly type: 'MSG'; readonly message: INatsMessage }
  | { readonly type: 'PING' }
  | { readonly type: 'PONG' }
  | { readonly type: 'OK' }
  | { readonly type: 'ERR'; readonly error: string };

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();
const CRLF = new Uint8Array([13, 10]);
const SUBJECT_RE = /^[^\s]+$/;

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function findCrlf(buf: Uint8Array, from = 0): number {
  for (let i = from; i < buf.byteLength - 1; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

function parseHeadersBlock(raw: Uint8Array): Record<string, string> {
  const text = DECODER.decode(raw);
  const lines = text.split('\r\n');
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    headers[key] = value;
  }
  if (lines[0]?.startsWith('NATS/1.0 ')) {
    const statusParts = lines[0].slice('NATS/1.0 '.length).trim();
    if (statusParts) headers['Nats-Status'] = statusParts;
  }
  return headers;
}

function encodeHeadersBlock(headers: Readonly<Record<string, string>>): Uint8Array {
  let block = 'NATS/1.0\r\n';
  for (const [key, value] of Object.entries(headers)) {
    if (/[\r\n:]/.test(key) || /[\r\n]/.test(value)) {
      throw new NatsValidationError(`Invalid NATS header "${key}"`, 'headers');
    }
    block += `${key}: ${value}\r\n`;
  }
  block += '\r\n';
  return ENCODER.encode(block);
}

/** Encodes client-to-server NATS wire commands as UTF-8/binary frames. */
export class NatsWireEncoder {
  static assertSubject(subject: string, field = 'subject'): void {
    if (!subject || !SUBJECT_RE.test(subject)) {
      throw new NatsValidationError(`Invalid NATS ${field}: ${JSON.stringify(subject)}`, field);
    }
  }

  static connect(payload: INatsConnectPayload): Uint8Array {
    return ENCODER.encode(`CONNECT ${JSON.stringify(payload)}\r\n`);
  }

  static ping(): Uint8Array {
    return ENCODER.encode('PING\r\n');
  }

  static pong(): Uint8Array {
    return ENCODER.encode('PONG\r\n');
  }

  static sub(subject: string, sid: string, queue?: string): Uint8Array {
    NatsWireEncoder.assertSubject(subject);
    const line = queue ? `SUB ${subject} ${queue} ${sid}\r\n` : `SUB ${subject} ${sid}\r\n`;
    return ENCODER.encode(line);
  }

  static unsub(sid: string, maxMsgs?: number): Uint8Array {
    const line = maxMsgs !== undefined ? `UNSUB ${sid} ${maxMsgs}\r\n` : `UNSUB ${sid}\r\n`;
    return ENCODER.encode(line);
  }

  static pub(
    subject: string,
    payload: Uint8Array,
    options?: { readonly reply?: string; readonly headers?: Readonly<Record<string, string>> },
  ): Uint8Array {
    NatsWireEncoder.assertSubject(subject);
    if (options?.reply) NatsWireEncoder.assertSubject(options.reply, 'reply');
    const headers = options?.headers && Object.keys(options.headers).length > 0
      ? encodeHeadersBlock(options.headers)
      : null;
    if (headers) {
      const total = headers.byteLength + payload.byteLength;
      const head = options?.reply
        ? `HPUB ${subject} ${options.reply} ${headers.byteLength} ${total}\r\n`
        : `HPUB ${subject} ${headers.byteLength} ${total}\r\n`;
      return concatBytes([ENCODER.encode(head), headers, payload, CRLF]);
    }
    const head = options?.reply
      ? `PUB ${subject} ${options.reply} ${payload.byteLength}\r\n`
      : `PUB ${subject} ${payload.byteLength}\r\n`;
    return concatBytes([ENCODER.encode(head), payload, CRLF]);
  }
}

/** Stateful incremental parser for server-to-client NATS frames over WebSocket binary/text chunks. */
export class NatsWireParser {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): TNatsServerFrame[] {
    if (chunk.byteLength === 0) return [];
    this.buffer = this.buffer.byteLength === 0 ? chunk : concatBytes([this.buffer, chunk]);
    const frames: TNatsServerFrame[] = [];
    while (this.buffer.byteLength > 0) {
      const lineEnd = findCrlf(this.buffer, 0);
      if (lineEnd < 0) break;
      const line = DECODER.decode(this.buffer.subarray(0, lineEnd));
      const consumed = this.parseLine(line, lineEnd + 2, frames);
      if (consumed === 0) break;
      this.buffer = consumed >= this.buffer.byteLength
        ? new Uint8Array(0)
        : this.buffer.subarray(consumed);
    }
    return frames;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }

  private parseLine(line: string, bodyStart: number, out: TNatsServerFrame[]): number {
    if (line === 'PING') {
      out.push({ type: 'PING' });
      return bodyStart;
    }
    if (line === 'PONG') {
      out.push({ type: 'PONG' });
      return bodyStart;
    }
    if (line === '+OK') {
      out.push({ type: 'OK' });
      return bodyStart;
    }
    if (line.startsWith('-ERR')) {
      const detail = line.slice(4).trim().replace(/^'|'$/g, '');
      out.push({ type: 'ERR', error: detail || 'Unknown NATS error' });
      return bodyStart;
    }
    if (line.startsWith('INFO ')) {
      let info: INatsServerInfo;
      try {
        info = JSON.parse(line.slice(5)) as INatsServerInfo;
      } catch (error) {
        throw new NatsProtocolError(`Malformed NATS INFO frame: ${line}`, {
          parentError: error instanceof Error ? error : undefined,
        });
      }
      out.push({ type: 'INFO', info });
      return bodyStart;
    }
    if (line.startsWith('MSG ') || line.startsWith('HMSG ')) {
      return this.parseMsgFrame(line, bodyStart, out);
    }
    throw new NatsProtocolError(`Unexpected NATS control line: ${line}`);
  }

  private parseMsgFrame(
    line: string,
    bodyStart: number,
    out: TNatsServerFrame[],
  ): number {
    const hasHeaders = line.startsWith('HMSG ');
    const parts = line.split(' ');
    const minParts = hasHeaders ? 5 : 4;
    if (parts.length < minParts || parts.length > minParts + 1) {
      throw new NatsProtocolError(`Malformed NATS ${hasHeaders ? 'HMSG' : 'MSG'} header: ${line}`);
    }
    const subject = parts[1];
    const sid = parts[2];
    const hasReply = parts.length === minParts + 1;
    const reply = hasReply ? parts[3] : undefined;
    const hdrBytes = hasHeaders ? Number(parts[hasReply ? 4 : 3]) : 0;
    const totalBytes = Number(parts[parts.length - 1]);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || hdrBytes < 0 || hdrBytes > totalBytes) {
      throw new NatsProtocolError(`Invalid NATS payload length in line: ${line}`);
    }
    const frameEnd = bodyStart + totalBytes + 2;
    if (this.buffer.byteLength < frameEnd) return 0;
    const headers = hasHeaders ? parseHeadersBlock(this.buffer.subarray(bodyStart, bodyStart + hdrBytes)) : undefined;
    const payload = this.buffer.slice(bodyStart + hdrBytes, bodyStart + totalBytes);
    out.push({ type: 'MSG', message: { subject, sid, reply, headers, payload } });
    return frameEnd;
  }
}
