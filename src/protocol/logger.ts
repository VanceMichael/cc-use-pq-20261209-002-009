import { DeskFault, digest, integer, sameDigest, token, Reader, Writer } from './format.js';
import { MAX_CLOCK } from '../transit/intervals.js';

/**
 * 随车记录器批次包（CDLG）。
 *
 * 与检查包不同，这个容器把每条片段做成独立定帧并带各自的 SHA-256 校验：
 * 一条片段字节损坏只会被标记为 corrupt，同包其他片段仍可被识别和入库；
 * 时间倒挂等语义矛盾在校验通过后单独标记为 contradictory。
 *
 * 布局（小端）：
 *   头部固定 6 字节: magic 'CDLG' | version u8=1 | reserved u8=0
 *   头部正文: packetId string | batchId string | loggerId string | uploadedAt u64 | count u16
 *   每条帧: frameLength u32 | payload | sha256(payload)（32 字节）
 *   payload: tag u8=1 | segmentId string | startAt u64 | endAt u64
 *            | humidityFlag u8 | [humidity u32]
 */

export const LOGGER_MAGIC = Buffer.from('CDLG', 'ascii');
export const LOGGER_VERSION = 1;
export const LOGGER_MAX_PACKET = 256 * 1024;
export const MAX_LOGGER_SEGMENTS = 256;
export const MAX_FRAME_CONTENT = 64 * 1024;
const DIGEST_BYTES = 32;
const SEGMENT_TAG = 1;

export type SegmentStatus = 'valid' | 'corrupt' | 'contradictory';

export interface LoggerSegmentInput {
  segmentId: string;
  startAt: number;
  endAt: number;
  /** 记录器附带的湿度读数（千分之一百分点），仅作佐证，不参与驻留并集计算。 */
  humidity?: number;
}

export interface LoggerBatchInput {
  packetId: string;
  batchId: string;
  loggerId: string;
  uploadedAt: number;
  segments: LoggerSegmentInput[];
}

export interface SegmentReport {
  /** 包内帧序号（从 0 开始）。 */
  index: number;
  /** 帧长度字段在整包中的绝对偏移。 */
  offset: number;
  /** 能从损坏帧中尽力读出的片段编号，读不出为 null。 */
  segmentId: string | null;
  status: SegmentStatus;
  /** ok | checksum | decode | reversed-interval | invalid-count ... */
  code: string;
  message: string;
  startAt: number | null;
  endAt: number | null;
  humidity: number | null;
  /** 有效片段载荷的 SHA-256（hex），作为入库与签收凭据的片段指纹。 */
  fingerprint: string | null;
}

export interface LoggerBatchReport {
  packetId: string;
  batchId: string;
  loggerId: string;
  uploadedAt: number;
  /** 整个批次包字节的 SHA-256（hex）。 */
  fingerprint: string;
  segments: SegmentReport[];
  validCount: number;
  corruptCount: number;
  contradictoryCount: number;
}

function encodeSegmentPayload(segment: LoggerSegmentInput): Buffer {
  const writer = new Writer();
  writer.byte(SEGMENT_TAG);
  writer.string(token(segment.segmentId, 'segment id'), 'segment id', 40);
  writer.time(segment.startAt);
  writer.time(segment.endAt);
  if (segment.humidity === undefined) {
    writer.byte(0);
  } else {
    integer(segment.humidity, 'segment humidity', 0, 2_000_000);
    writer.byte(1);
    writer.u32(segment.humidity);
  }
  return writer.finish();
}

export function encodeLoggerBatch(batch: LoggerBatchInput): Buffer {
  token(batch.packetId, 'logger packet id');
  token(batch.batchId, 'batch id');
  token(batch.loggerId, 'logger id');
  integer(batch.uploadedAt, 'uploaded at', 0, MAX_CLOCK);
  integer(batch.segments.length, 'logger segment count', 1, MAX_LOGGER_SEGMENTS);

  const prefix = Buffer.alloc(6);
  LOGGER_MAGIC.copy(prefix);
  prefix[4] = LOGGER_VERSION;
  prefix[5] = 0;

  const header = new Writer();
  header.string(batch.packetId, 'logger packet id', 40);
  header.string(batch.batchId, 'batch id', 40);
  header.string(batch.loggerId, 'logger id', 40);
  header.time(batch.uploadedAt);
  header.u16(batch.segments.length);

  const frames: Buffer[] = [];
  let budget = LOGGER_MAX_PACKET - prefix.length - header.finish().length;
  for (const segment of batch.segments) {
    const payload = encodeSegmentPayload(segment);
    if (payload.length + DIGEST_BYTES > MAX_FRAME_CONTENT) {
      throw new DeskFault('too-large', 'logger segment frame exceeds its byte budget');
    }
    const content = Buffer.concat([payload, digest(payload)]);
    const frame = new Writer();
    frame.u32(content.length);
    frame.bytes(content);
    const bytes = frame.finish();
    budget -= bytes.length;
    if (budget < 0) {
      throw new DeskFault('too-large', 'logger packet exceeds its byte budget');
    }
    frames.push(bytes);
  }
  return Buffer.concat([prefix, header.finish(), ...frames]);
}

function decodeSegmentPayload(payload: Buffer, baseOffset: number): LoggerSegmentInput {
  const reader = new Reader(payload, baseOffset);
  if (reader.byte() !== SEGMENT_TAG) {
    throw new DeskFault('invalid', 'unexpected logger segment record tag', reader.offset - 1);
  }
  const segmentId = token(reader.string('segment id', 40), 'segment id');
  const startAt = reader.time();
  const endAt = reader.time();
  const flag = reader.byte();
  if (flag === 1) {
    const humidity = integer(reader.u32(), 'segment humidity', 0, 2_000_000);
    reader.end();
    return { segmentId, startAt, endAt, humidity };
  }
  if (flag !== 0) {
    throw new DeskFault('invalid', 'invalid logger humidity presence flag', reader.offset - 1);
  }
  reader.end();
  return { segmentId, startAt, endAt };
}

/** Best-effort extraction of the segment id even when the frame fails checksum. */
function bestEffortSegmentId(payload: Buffer): string | null {
  try {
    if (payload.length < 3 || payload[0] !== SEGMENT_TAG) {
      return null;
    }
    const length = payload.readUInt16LE(1);
    if (!length || length > 40 || 3 + length > payload.length) {
      return null;
    }
    const id = new TextDecoder('utf8', { fatal: true }).decode(payload.subarray(3, 3 + length));
    return /^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function inspectFrame(index: number, offset: number, payload: Buffer, storedDigest: Buffer): SegmentReport {
  const idHint = bestEffortSegmentId(payload);
  if (!sameDigest(storedDigest, digest(payload))) {
    return {
      index, offset, segmentId: idHint, status: 'corrupt', code: 'checksum',
      message: 'segment checksum does not match its payload',
      startAt: null, endAt: null, humidity: null, fingerprint: null,
    };
  }
  let decoded: LoggerSegmentInput;
  try {
    decoded = decodeSegmentPayload(payload, offset + 4);
  } catch (error) {
    const fault = error instanceof DeskFault ? error : new DeskFault('invalid', String(error));
    const at = fault.offset === undefined ? '' : ` (byte ${fault.offset})`;
    return {
      index, offset, segmentId: idHint, status: 'corrupt', code: 'decode',
      message: `${fault.message}${at}`,
      startAt: null, endAt: null, humidity: null, fingerprint: null,
    };
  }
  if (decoded.endAt <= decoded.startAt) {
    return {
      index, offset, segmentId: decoded.segmentId, status: 'contradictory',
      code: 'reversed-interval',
      message: `segment ${decoded.segmentId} has endAt ${decoded.endAt} not after startAt ${decoded.startAt}`,
      startAt: decoded.startAt, endAt: decoded.endAt, humidity: decoded.humidity ?? null,
      fingerprint: digest(payload).toString('hex'),
    };
  }
  return {
    index, offset, segmentId: decoded.segmentId, status: 'valid', code: 'ok', message: '',
    startAt: decoded.startAt, endAt: decoded.endAt, humidity: decoded.humidity ?? null,
    fingerprint: digest(payload).toString('hex'),
  };
}

/**
 * Parse a logger batch without throwing away the whole upload when individual
 * frames are damaged. Container-level framing errors still raise DeskFault.
 */
export function parseLoggerBatch(bytes: Buffer): LoggerBatchReport {
  if (bytes.length > LOGGER_MAX_PACKET) {
    throw new DeskFault('too-large', 'logger packet exceeds its byte budget');
  }
  const reader = new Reader(bytes, 0);
  if (!reader.take(4).equals(LOGGER_MAGIC)) {
    throw new DeskFault('invalid', 'unrecognized logger packet identifier', 0);
  }
  if (reader.byte() !== LOGGER_VERSION) {
    throw new DeskFault('invalid', 'unsupported logger packet version', 4);
  }
  if (reader.byte() !== 0) {
    throw new DeskFault('invalid', 'reserved logger header byte must be zero', 5);
  }
  const packetId = token(reader.string('packet id', 40), 'logger packet id');
  const batchId = token(reader.string('batch id', 40), 'batch id');
  const loggerId = token(reader.string('logger id', 40), 'logger id');
  const uploadedAt = reader.time();
  const countOffset = reader.offset;
  const count = reader.u16();
  if (count < 1 || count > MAX_LOGGER_SEGMENTS) {
    throw new DeskFault('invalid', 'logger segment count is outside its permitted range', countOffset - 2);
  }

  const segments: SegmentReport[] = [];
  for (let index = 0; index < count; index += 1) {
    const offset = reader.offset;
    const frameLength = reader.u32();
    if (frameLength < DIGEST_BYTES + 1 || frameLength > MAX_FRAME_CONTENT) {
      throw new DeskFault('invalid', 'invalid logger segment frame length', offset);
    }
    const content = reader.take(frameLength);
    const storedDigest = content.subarray(content.length - DIGEST_BYTES);
    const payload = content.subarray(0, content.length - DIGEST_BYTES);
    segments.push(inspectFrame(index, offset, payload, storedDigest));
  }
  reader.end();

  const report: LoggerBatchReport = {
    packetId, batchId, loggerId, uploadedAt,
    fingerprint: digest(bytes).toString('hex'),
    segments,
    validCount: segments.filter(segment => segment.status === 'valid').length,
    corruptCount: segments.filter(segment => segment.status === 'corrupt').length,
    contradictoryCount: segments.filter(segment => segment.status === 'contradictory').length,
  };
  return report;
}
