import { CollectionDesk } from '../src/desk/desk.js';
import { encodeLoggerBatch, parseLoggerBatch, type LoggerBatchInput, type LoggerBatchReport } from '../src/protocol/logger.js';
import type { AcceptanceIssueRequest, PositionInput, TransitBatchInput, TransitItemInput } from '../src/transit/office.js';

/** Fixed 32-byte key for the fictional rehearsal and tests. */
export const transitKey = Buffer.alloc(32, 0x5a);

export const positionDry: PositionInput = {
  id: 'POS-DRY',
  displayName: '干库恒温仓位 A（铜器）',
  // 并集后的最长连续暴露 600ms；按片段长度直接累加会得到 770，验证重叠不重复计数。
  maxContinuousMs: 720,
  receiveTimeoutMs: 600,
  receiptHumidityMax: 200,
};

export const positionStrict: PositionInput = {
  id: 'POS-STRICT',
  displayName: '干库限时仓位 B（敏件）',
  maxContinuousMs: 1000,
  receiveTimeoutMs: 200,
  receiptHumidityMax: 300,
};

export const positionCell: PositionInput = {
  id: 'POS-CELL',
  displayName: '隔离处置仓位 C',
  maxContinuousMs: 200,
  receiveTimeoutMs: null,
  receiptHumidityMax: 300,
};

export const batch: TransitBatchInput = {
  id: 'BATCH-7',
  label: '撤展潮湿区转运批次 7',
  // 关键潮湿区间：1000..1600（抽象时钟，单位与现有演示一致用小整数表示毫秒）。
  dampStartAt: 1000,
  dampEndAt: 1600,
  arrivedAt: 1700,
};

export const itemAlpha: TransitItemInput = {
  id: 'ITEM-ALPHA',
  label: '借展铜鼓丙',
  batchId: 'BATCH-7',
  positionId: 'POS-DRY',
  receiptHumidity: 120,
};

export const itemLate: TransitItemInput = {
  id: 'ITEM-LATE',
  label: '借展木构件丁',
  batchId: 'BATCH-7',
  positionId: 'POS-STRICT',
  receiptHumidity: 110,
};

export const itemOver: TransitItemInput = {
  id: 'ITEM-OVER',
  label: '借展织物戊',
  batchId: 'BATCH-7',
  positionId: 'POS-CELL',
  // 收件点读数完全正常，仍不能掩盖已证明的超长连续暴露。
  receiptHumidity: 10,
};

/**
 * 第一台记录器 PKT-LOG1：
 *  - SEG-A1 [1000,1250]、SEG-A2 [1450,1600] 有效；
 *  - SEG-A3 [1250,1450] 先以正常字节编码，演示时再翻坏其载荷字节；
 *  - SEG-A4 时间倒挂（end 1480 < start 1500），校验通过但语义矛盾。
 */
export const packetLog1: LoggerBatchInput = {
  packetId: 'PKT-LOG1',
  batchId: 'BATCH-7',
  loggerId: 'LOG-1',
  uploadedAt: 1650,
  segments: [
    { segmentId: 'SEG-A1', startAt: 1000, endAt: 1250, humidity: 180 },
    { segmentId: 'SEG-A2', startAt: 1450, endAt: 1600, humidity: 176 },
    { segmentId: 'SEG-A3', startAt: 1250, endAt: 1450, humidity: 190 },
    { segmentId: 'SEG-A4', startAt: 1500, endAt: 1480, humidity: 170 },
  ],
};

/** 第二台记录器 PKT-LOG2：与 LOG-1 重叠，并把中间缺口向两侧推进。 */
export const packetLog2: LoggerBatchInput = {
  packetId: 'PKT-LOG2',
  batchId: 'BATCH-7',
  loggerId: 'LOG-2',
  uploadedAt: 1660,
  segments: [
    { segmentId: 'SEG-B1', startAt: 1150, endAt: 1300, humidity: 185 },
    { segmentId: 'SEG-B2', startAt: 1400, endAt: 1500, humidity: 178 },
  ],
};

/** 断开的第三台记录器晚些补交：一段桥接剩余缺口 [1300,1400]。 */
export const packetLog3Backfill: LoggerBatchInput = {
  packetId: 'PKT-LOG3',
  batchId: 'BATCH-7',
  loggerId: 'LOG-3',
  uploadedAt: 2000,
  segments: [
    { segmentId: 'SEG-C1', startAt: 1290, endAt: 1410, humidity: 182 },
  ],
};

/** 损坏片段 SEG-A3 的正确补交（同编号、同时间范围、完好字节）。 */
export const packetFixA3: LoggerBatchInput = {
  packetId: 'PKT-FIX-A3',
  batchId: 'BATCH-7',
  loggerId: 'LOG-1',
  uploadedAt: 1900,
  segments: [
    { segmentId: 'SEG-A3', startAt: 1250, endAt: 1450, humidity: 190 },
  ],
};

export const acceptanceAlpha: AcceptanceIssueRequest = {
  id: 'ACC-ALPHA-1',
  itemId: 'ITEM-ALPHA',
  signer: 'WH-CLERK-1',
  seal: 'SEAL-WH-07',
  issuedAt: 2150,
};

export const reconfirmLate = {
  reviewer: 'WH-LEAD',
  evidence: '超过仓位接收时限，现场复核封条、湿度读数与记录链后重新确认可签收',
  decidedAt: 2050,
};

export function encodedLog1(): Buffer {
  return encodeLoggerBatch(packetLog1);
}

export function encodedLog2(): Buffer {
  return encodeLoggerBatch(packetLog2);
}

export function encodedLog3(): Buffer {
  return encodeLoggerBatch(packetLog3Backfill);
}

export function encodedFixA3(): Buffer {
  return encodeLoggerBatch(packetFixA3);
}

/**
 * Take a valid packet and flip one payload byte inside the given frame so that
 * the frame's per-segment checksum fails while framing stays intact.
 */
export function corruptFrame(packet: Buffer, report: LoggerBatchReport, index: number, payloadOffset = 12): Buffer {
  const frame = report.segments[index];
  if (!frame) {
    throw new Error(`no segment report at index ${index}`);
  }
  const damaged = Buffer.from(packet);
  // report.offset points at the u32 frame length; content (and payload) start 4 bytes later.
  const target = frame.offset + 4 + payloadOffset;
  if (target >= damaged.length) {
    throw new Error('corruption offset outside packet');
  }
  damaged[target] = damaged[target]! ^ 0xff;
  return damaged;
}

/** The PKT-LOG1 bytes with its SEG-A3 frame damaged (index 2). */
export function damagedLog1Packet(): Buffer {
  const good = encodedLog1();
  const report = parseLoggerBatch(good);
  return corruptFrame(good, report, 2);
}

export function setupTransit(location = ':memory:'): CollectionDesk {
  const desk = new CollectionDesk(location, transitKey);
  desk.transit.registerPosition(positionDry);
  desk.transit.registerPosition(positionStrict);
  desk.transit.registerPosition(positionCell);
  desk.transit.registerBatch(batch);
  desk.transit.registerItem(itemAlpha);
  desk.transit.registerItem(itemLate);
  desk.transit.registerItem(itemOver);
  return desk;
}
