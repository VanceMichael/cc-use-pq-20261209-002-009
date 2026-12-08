import { createHash, createHmac } from 'node:crypto';
import { decodeEnvelope, DeskFault, encodeEnvelope, Reader, sameDigest, token, Writer } from '../protocol/format.js';
import type { Interval } from './intervals.js';
import type { DecisionReason, ReceiptHumidityView, ReconfirmationRecord } from './decision.js';

/**
 * 入库签收凭据（acceptance receipt）。
 *
 * 与馆际交接回执一样：CDSK 信封（含 SHA-256 摘要）之外再附 32 字节 HMAC-SHA256，
 * 密钥来自 DESK_KEY。凭据把签收当时使用的仓位规则快照、关键时间窗、并集区间、
 * 每条片段的来源指纹、判定理由和重新确认记录全部固化进二进制，
 * 离线环境仅凭凭据和密钥即可复核“当时依据什么时间、什么仓位规则签收”。
 * 已签发凭据不可变；补交只影响尚未签收对象的新判定。
 */

export interface AcceptanceSegmentProof {
  segmentId: string;
  loggerId: string;
  packetId: string;
  startAt: number;
  endAt: number;
  fingerprint: string;
}

export interface AcceptanceDocument {
  id: string;
  itemId: string;
  batchId: string;
  positionId: string;
  signer: string;
  seal: string;
  issuedAt: number;
  evaluatedAt: number;
  verdict: 'accept';
  positionName: string;
  maxContinuousMs: number;
  receiveTimeoutMs: number | null;
  receiptHumidityMax: number | null;
  ruleFingerprint: string;
  windowStart: number;
  windowEnd: number;
  arrivedAt: number;
  deadlineAt: number | null;
  coveredMs: number;
  gapMs: number;
  longestContinuousMs: number;
  intervals: Interval[];
  segments: AcceptanceSegmentProof[];
  reasons: DecisionReason[];
  reconfirmation: ReconfirmationRecord | null;
  receiptHumidity: ReceiptHumidityView | null;
}

const TAG_IDENTITY = 1;
const TAG_RULE = 2;
const TAG_TIMELINE = 3;
const TAG_INTERVAL = 4;
const TAG_PROOF = 5;
const TAG_RECONFIRM = 6;
const TAG_REASON = 7;
const TAG_RECEIPT_HUMIDITY = 8;

const severityByte: Record<DecisionReason['severity'], number> = { block: 1, info: 2, warn: 3 };
const severityFromByte = (value: number): DecisionReason['severity'] =>
  value === 1 ? 'block' : value === 3 ? 'warn' : 'info';

export function ruleFingerprintOf(rule: {
  positionId: string;
  maxContinuousMs: number;
  receiveTimeoutMs: number | null;
  receiptHumidityMax: number | null;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([
      rule.positionId, rule.maxContinuousMs, rule.receiveTimeoutMs, rule.receiptHumidityMax,
    ]))
    .digest('hex');
}

function encodeIdentity(doc: AcceptanceDocument): Buffer {
  const writer = new Writer();
  writer.byte(TAG_IDENTITY);
  writer.string(token(doc.id, 'acceptance id'), 'acceptance id', 40);
  writer.string(token(doc.itemId, 'item id'), 'item id', 40);
  writer.string(token(doc.batchId, 'batch id'), 'batch id', 40);
  writer.string(token(doc.positionId, 'position id'), 'position id', 40);
  writer.string(token(doc.signer, 'signer'), 'signer', 40);
  writer.string(token(doc.seal, 'seal'), 'seal', 40);
  writer.time(doc.issuedAt);
  writer.time(doc.evaluatedAt);
  writer.byte(1); // verdict: accept
  return writer.finish();
}

function readIdentity(reader: Reader): Pick<AcceptanceDocument,
  'id' | 'itemId' | 'batchId' | 'positionId' | 'signer' | 'seal' | 'issuedAt' | 'evaluatedAt'> {
  if (reader.byte() !== TAG_IDENTITY) {
    throw new DeskFault('invalid', 'acceptance identity record is missing');
  }
  const id = token(reader.string('acceptance id', 40), 'acceptance id');
  const itemId = token(reader.string('item id', 40), 'item id');
  const batchId = token(reader.string('batch id', 40), 'batch id');
  const positionId = token(reader.string('position id', 40), 'position id');
  const signer = token(reader.string('signer', 40), 'signer');
  const seal = token(reader.string('seal', 40), 'seal');
  const issuedAt = reader.time();
  const evaluatedAt = reader.time();
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'acceptance document must record an accepted verdict', reader.offset - 1);
  }
  reader.end();
  return { id, itemId, batchId, positionId, signer, seal, issuedAt, evaluatedAt };
}

function encodeRule(doc: AcceptanceDocument): Buffer {
  const writer = new Writer();
  writer.byte(TAG_RULE);
  writer.string(doc.positionName, 'position name', 120);
  writer.time(doc.maxContinuousMs);
  if (doc.receiveTimeoutMs === null) {
    writer.byte(0);
  } else {
    writer.byte(1);
    writer.time(doc.receiveTimeoutMs);
  }
  if (doc.receiptHumidityMax === null) {
    writer.byte(0);
  } else {
    writer.byte(1);
    writer.u32(doc.receiptHumidityMax);
  }
  if (!/^[a-f0-9]{64}$/.test(doc.ruleFingerprint)) {
    throw new DeskFault('invalid', 'rule fingerprint is invalid');
  }
  writer.bytes(Buffer.from(doc.ruleFingerprint, 'hex'));
  return writer.finish();
}

function readRule(reader: Reader): Pick<AcceptanceDocument,
  'positionName' | 'maxContinuousMs' | 'receiveTimeoutMs' | 'receiptHumidityMax' | 'ruleFingerprint'> {
  if (reader.byte() !== TAG_RULE) {
    throw new DeskFault('invalid', 'acceptance rule record is missing');
  }
  const positionName = reader.string('position name', 120);
  const maxContinuousMs = reader.time();
  const timeoutFlag = reader.byte();
  const receiveTimeoutMs = timeoutFlag === 1 ? reader.time() : timeoutFlag === 0 ? null
    : (() => { throw new DeskFault('invalid', 'invalid timeout presence flag', reader.offset - 1); })();
  const humidityFlag = reader.byte();
  const receiptHumidityMax = humidityFlag === 1 ? reader.u32() : humidityFlag === 0 ? null
    : (() => { throw new DeskFault('invalid', 'invalid humidity max presence flag', reader.offset - 1); })();
  const ruleFingerprint = reader.take(32).toString('hex');
  reader.end();
  return { positionName, maxContinuousMs, receiveTimeoutMs, receiptHumidityMax, ruleFingerprint };
}

function encodeTimeline(doc: AcceptanceDocument): Buffer {
  const writer = new Writer();
  writer.byte(TAG_TIMELINE);
  writer.time(doc.windowStart);
  writer.time(doc.windowEnd);
  writer.time(doc.arrivedAt);
  if (doc.deadlineAt === null) {
    writer.byte(0);
  } else {
    writer.byte(1);
    writer.time(doc.deadlineAt);
  }
  writer.time(doc.coveredMs);
  writer.time(doc.gapMs);
  writer.time(doc.longestContinuousMs);
  return writer.finish();
}

function readTimeline(reader: Reader): Pick<AcceptanceDocument,
  'windowStart' | 'windowEnd' | 'arrivedAt' | 'deadlineAt' | 'coveredMs' | 'gapMs' | 'longestContinuousMs'> {
  if (reader.byte() !== TAG_TIMELINE) {
    throw new DeskFault('invalid', 'acceptance timeline record is missing');
  }
  const windowStart = reader.time();
  const windowEnd = reader.time();
  const arrivedAt = reader.time();
  const deadlineFlag = reader.byte();
  const deadlineAt = deadlineFlag === 1 ? reader.time() : deadlineFlag === 0 ? null
    : (() => { throw new DeskFault('invalid', 'invalid deadline presence flag', reader.offset - 1); })();
  const coveredMs = reader.time();
  const gapMs = reader.time();
  const longestContinuousMs = reader.time();
  reader.end();
  return { windowStart, windowEnd, arrivedAt, deadlineAt, coveredMs, gapMs, longestContinuousMs };
}

function encodeInterval(interval: Interval): Buffer {
  const writer = new Writer();
  writer.byte(TAG_INTERVAL);
  writer.time(interval.start);
  writer.time(interval.end);
  return writer.finish();
}

function readInterval(reader: Reader): Interval {
  if (reader.byte() !== TAG_INTERVAL) {
    throw new DeskFault('invalid', 'unexpected acceptance interval record');
  }
  const start = reader.time();
  const end = reader.time();
  reader.end();
  return { start, end };
}

function encodeProof(proof: AcceptanceSegmentProof): Buffer {
  const writer = new Writer();
  writer.byte(TAG_PROOF);
  writer.string(token(proof.segmentId, 'segment id'), 'segment id', 40);
  writer.string(token(proof.loggerId, 'logger id'), 'logger id', 40);
  writer.string(token(proof.packetId, 'packet id'), 'packet id', 40);
  writer.time(proof.startAt);
  writer.time(proof.endAt);
  if (!/^[a-f0-9]{64}$/.test(proof.fingerprint)) {
    throw new DeskFault('invalid', 'segment fingerprint is invalid');
  }
  writer.bytes(Buffer.from(proof.fingerprint, 'hex'));
  return writer.finish();
}

function readProof(reader: Reader): AcceptanceSegmentProof {
  if (reader.byte() !== TAG_PROOF) {
    throw new DeskFault('invalid', 'unexpected acceptance proof record');
  }
  const segmentId = token(reader.string('segment id', 40), 'segment id');
  const loggerId = token(reader.string('logger id', 40), 'logger id');
  const packetId = token(reader.string('packet id', 40), 'packet id');
  const startAt = reader.time();
  const endAt = reader.time();
  const fingerprint = reader.take(32).toString('hex');
  reader.end();
  return { segmentId, loggerId, packetId, startAt, endAt, fingerprint };
}

function encodeReconfirmation(record: ReconfirmationRecord): Buffer {
  const writer = new Writer();
  writer.byte(TAG_RECONFIRM);
  writer.string(token(record.reviewer, 'reviewer'), 'reviewer', 40);
  writer.string(record.evidence, 'reconfirmation evidence', 512);
  writer.time(record.decidedAt);
  return writer.finish();
}

function readReconfirmation(reader: Reader): ReconfirmationRecord {
  if (reader.byte() !== TAG_RECONFIRM) {
    throw new DeskFault('invalid', 'unexpected reconfirmation record');
  }
  const reviewer = token(reader.string('reviewer', 40), 'reviewer');
  const evidence = reader.string('reconfirmation evidence', 512);
  const decidedAt = reader.time();
  reader.end();
  return { reviewer, evidence, decidedAt };
}

function encodeReason(reason: DecisionReason): Buffer {
  const writer = new Writer();
  writer.byte(TAG_REASON);
  writer.string(reason.code, 'reason code', 40);
  writer.byte(severityByte[reason.severity]);
  writer.string(reason.detail, 'reason detail', 512);
  return writer.finish();
}

function readReason(reader: Reader): DecisionReason {
  if (reader.byte() !== TAG_REASON) {
    throw new DeskFault('invalid', 'unexpected acceptance reason record');
  }
  const code = reader.string('reason code', 40) as DecisionReason['code'];
  const severity = severityFromByte(reader.byte());
  const detail = reader.string('reason detail', 512);
  reader.end();
  return { code, severity, detail };
}

function encodeReceiptHumidity(view: ReceiptHumidityView): Buffer {
  const writer = new Writer();
  writer.byte(TAG_RECEIPT_HUMIDITY);
  writer.u32(view.value);
  writer.byte(view.normal ? 1 : 0);
  return writer.finish();
}

function readReceiptHumidity(reader: Reader, max: number | null): ReceiptHumidityView {
  if (reader.byte() !== TAG_RECEIPT_HUMIDITY) {
    throw new DeskFault('invalid', 'unexpected receipt humidity record');
  }
  const value = reader.u32();
  const normal = reader.byte() === 1;
  reader.end();
  return { value, max, normal };
}

function sign(key: Buffer, data: Buffer): Buffer {
  if (key.length !== 32) {
    throw new DeskFault('invalid', 'acceptance verification key must be 32 bytes');
  }
  return createHmac('sha256', key).update(data).digest();
}

export function sealAcceptance(document: AcceptanceDocument, key: Buffer): Buffer {
  const records: Buffer[] = [
    encodeIdentity(document),
    encodeRule(document),
    encodeTimeline(document),
    ...document.intervals.map(encodeInterval),
    ...document.segments.map(encodeProof),
    ...(document.reconfirmation ? [encodeReconfirmation(document.reconfirmation)] : []),
    ...(document.receiptHumidity ? [encodeReceiptHumidity(document.receiptHumidity)] : []),
    ...document.reasons.map(encodeReason),
  ];
  const data = encodeEnvelope('acceptance', records);
  return Buffer.concat([data, sign(key, data)]);
}

export function verifyAcceptance(bytes: Buffer, key: Buffer): AcceptanceDocument {
  if (bytes.length < 32) {
    throw new DeskFault('invalid', 'acceptance signature is truncated');
  }
  const data = bytes.subarray(0, bytes.length - 32);
  const proof = bytes.subarray(data.length);
  const { records } = decodeEnvelope(data, 'acceptance');
  if (!sameDigest(proof, sign(key, data))) {
    throw new DeskFault('forbidden', 'acceptance signature could not be verified');
  }
  if (records.length < 3) {
    throw new DeskFault('invalid', 'acceptance document is incomplete');
  }
  const identity = readIdentity(records[0]!);
  const rule = readRule(records[1]!);
  const timeline = readTimeline(records[2]!);
  const intervals: Interval[] = [];
  const segments: AcceptanceSegmentProof[] = [];
  const reasons: DecisionReason[] = [];
  let reconfirmation: ReconfirmationRecord | null = null;
  let receiptHumidity: ReceiptHumidityView | null = null;
  for (const reader of records.slice(3)) {
    const tag = reader.peekByte();
    if (tag === TAG_INTERVAL) {
      intervals.push(readInterval(reader));
    } else if (tag === TAG_PROOF) {
      segments.push(readProof(reader));
    } else if (tag === TAG_RECONFIRM) {
      reconfirmation = readReconfirmation(reader);
    } else if (tag === TAG_REASON) {
      reasons.push(readReason(reader));
    } else if (tag === TAG_RECEIPT_HUMIDITY) {
      receiptHumidity = readReceiptHumidity(reader, rule.receiptHumidityMax);
    } else {
      throw new DeskFault('invalid', 'unrecognized acceptance record');
    }
  }
  return {
    ...identity,
    verdict: 'accept',
    ...rule,
    ...timeline,
    intervals,
    segments,
    reasons,
    reconfirmation,
    receiptHumidity,
  };
}
