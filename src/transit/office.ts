import { DeskFault, digest, integer, sameDigest, text, token } from '../protocol/format.js';
import { parseLoggerBatch, type LoggerBatchReport, type SegmentReport } from '../protocol/logger.js';
import { CollectionDatabase } from '../register/database.js';
import {
  buildDecision,
  type TransitDecision,
  type ReconfirmationRecord,
  type StoredSegmentEvidence,
} from './decision.js';
import {
  sealAcceptance,
  verifyAcceptance,
  ruleFingerprintOf,
  type AcceptanceDocument,
  type AcceptanceSegmentProof,
} from './acceptance.js';

const MAX_TIME = 8_640_000_000_000_000;
const EVIDENCE_LIMIT = 512;

export interface PositionInput {
  id: string;
  displayName: string;
  /** 仓位允许的最长连续潮湿暴露（毫秒）；超过即留待处置。 */
  maxContinuousMs: number;
  /** 抵达干库后允许完成签收的时长（毫秒）；null 表示不设接收时限。 */
  receiveTimeoutMs: number | null;
  /** 收件点湿度参考上限（千分之一百分点），仅作对照，不决定驻留结论。 */
  receiptHumidityMax: number | null;
}

export interface TransitBatchInput {
  id: string;
  label: string;
  dampStartAt: number;
  dampEndAt: number;
  /** 批次抵达较干库房收件台的时刻（接收时限起算点）。 */
  arrivedAt: number;
}

export interface TransitItemInput {
  id: string;
  label: string;
  batchId: string;
  positionId: string;
  /** 抵达收件点时的单个湿度读数；可为 null（未记录）。 */
  receiptHumidity: number | null;
}

export interface TransitItemView {
  id: string;
  label: string;
  batchId: string;
  positionId: string;
  receiptHumidity: number | null;
  acceptanceId: string | null;
}

export interface ReconfirmationInput {
  reviewer: string;
  evidence: string;
  decidedAt: number;
}

export interface AcceptanceIssueRequest {
  id: string;
  itemId: string;
  signer: string;
  seal: string;
  issuedAt: number;
}

export interface LoggerIngestResult {
  report: LoggerBatchReport;
  repeated: boolean;
  storedSegments: number;
  duplicateSegments: number;
}

export interface TransitEvent {
  sequence: number;
  action: string;
  reference: string;
  time: number;
}

interface PositionRow {
  id: string;
  display_name: string;
  max_continuous_ms: number;
  receive_timeout_ms: number | null;
  receipt_humidity_max: number | null;
}

interface BatchRow {
  id: string;
  label: string;
  damp_start_at: number;
  damp_end_at: number;
  arrived_at: number;
}

interface ItemRow {
  id: string;
  label: string;
  batch_id: string;
  position_id: string;
  receipt_humidity: number | null;
  acceptance_id: string | null;
}

interface SegmentRow {
  segment_id: string;
  packet_id: string;
  batch_id: string;
  logger_id: string;
  start_at: number;
  end_at: number;
  humidity: number | null;
  fingerprint: string;
}

export class TransitOffice {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new DeskFault('invalid', 'acceptance signing key must be 32 bytes');
    }
  }

  // ---- 仓位规则、批次与展品登记 -------------------------------------------------

  registerPosition(input: PositionInput): void {
    token(input.id, 'position id');
    text(input.displayName, 'position display name', 120);
    integer(input.maxContinuousMs, 'max continuous exposure', 0, MAX_TIME);
    if (input.receiveTimeoutMs !== null) {
      integer(input.receiveTimeoutMs, 'receive timeout', 0, MAX_TIME);
    }
    if (input.receiptHumidityMax !== null) {
      integer(input.receiptHumidityMax, 'receipt humidity max', 0, 2_000_000);
    }
    this.db.write(() => {
      if (this.db.query.prepare('SELECT id FROM positions WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'position id is already registered');
      }
      this.db.query.prepare(`INSERT INTO positions
        (id,display_name,max_continuous_ms,receive_timeout_ms,receipt_humidity_max)
        VALUES(?,?,?,?,?)`).run(
        input.id, input.displayName, input.maxContinuousMs,
        input.receiveTimeoutMs, input.receiptHumidityMax,
      );
    });
  }

  registerBatch(input: TransitBatchInput): void {
    token(input.id, 'batch id');
    text(input.label, 'batch label', 120);
    integer(input.dampStartAt, 'damp window start', 0, MAX_TIME - 1);
    integer(input.dampEndAt, 'damp window end', 1, MAX_TIME);
    integer(input.arrivedAt, 'arrival time', 0, MAX_TIME);
    if (input.dampEndAt <= input.dampStartAt) {
      throw new DeskFault('invalid', 'the humid-zone window must end after it starts');
    }
    this.db.write(() => {
      if (this.db.query.prepare('SELECT id FROM transit_batches WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'batch id is already registered');
      }
      this.db.query.prepare(`INSERT INTO transit_batches
        (id,label,damp_start_at,damp_end_at,arrived_at) VALUES(?,?,?,?,?)`).run(
        input.id, input.label, input.dampStartAt, input.dampEndAt, input.arrivedAt,
      );
    });
  }

  registerItem(input: TransitItemInput): void {
    token(input.id, 'item id');
    text(input.label, 'item label', 120);
    token(input.batchId, 'batch id');
    token(input.positionId, 'position id');
    if (input.receiptHumidity !== null) {
      integer(input.receiptHumidity, 'receipt humidity', 0, 2_000_000);
    }
    this.db.write(() => {
      if (this.db.query.prepare('SELECT id FROM transit_items WHERE id=?').get(input.id)) {
        throw new DeskFault('conflict', 'item id is already registered');
      }
      this.requireBatchRow(input.batchId);
      this.requirePositionRow(input.positionId);
      this.db.query.prepare(`INSERT INTO transit_items
        (id,label,batch_id,position_id,receipt_humidity,acceptance_id)
        VALUES(?,?,?,?,?,NULL)`).run(
        input.id, input.label, input.batchId, input.positionId, input.receiptHumidity,
      );
      this.log(input.id, 'item-registered', input.positionId, input.receiptHumidity ?? 0);
    });
  }

  listPositions(): PositionInput[] {
    return this.db.query.prepare(`SELECT id,display_name AS displayName,
      max_continuous_ms AS maxContinuousMs, receive_timeout_ms AS receiveTimeoutMs,
      receipt_humidity_max AS receiptHumidityMax FROM positions ORDER BY id`)
      .all() as unknown as PositionInput[];
  }

  getPosition(id: string): PositionInput {
    token(id, 'position id');
    const row = this.requirePositionRow(id);
    return {
      id: row.id,
      displayName: row.display_name,
      maxContinuousMs: Number(row.max_continuous_ms),
      receiveTimeoutMs: row.receive_timeout_ms === null ? null : Number(row.receive_timeout_ms),
      receiptHumidityMax: row.receipt_humidity_max === null ? null : Number(row.receipt_humidity_max),
    };
  }

  listBatches(): Array<TransitBatchInput & { itemCount: number }> {
    return this.db.query.prepare(`SELECT b.id,b.label,b.damp_start_at AS dampStartAt,
      b.damp_end_at AS dampEndAt,b.arrived_at AS arrivedAt,
      (SELECT COUNT(*) FROM transit_items i WHERE i.batch_id=b.id) AS itemCount
      FROM transit_batches b ORDER BY b.id`).all() as unknown as Array<TransitBatchInput & { itemCount: number }>;
  }

  getBatch(id: string): TransitBatchInput {
    token(id, 'batch id');
    const row = this.requireBatchRow(id);
    return {
      id: row.id,
      label: row.label,
      dampStartAt: Number(row.damp_start_at),
      dampEndAt: Number(row.damp_end_at),
      arrivedAt: Number(row.arrived_at),
    };
  }

  listItems(): TransitItemView[] {
    return (this.db.query.prepare('SELECT * FROM transit_items ORDER BY id').all() as unknown as ItemRow[])
      .map(row => this.mapItem(row));
  }

  listItemsWithDecisions(evaluatedAt: number): Array<TransitItemView & { decision: TransitDecision }> {
    return this.listItems().map(item => ({ ...item, decision: this.decide(item.id, evaluatedAt) }));
  }

  private mapItem(row: ItemRow): TransitItemView {
    return {
      id: row.id,
      label: row.label,
      batchId: row.batch_id,
      positionId: row.position_id,
      receiptHumidity: row.receipt_humidity === null ? null : Number(row.receipt_humidity),
      acceptanceId: row.acceptance_id ?? null,
    };
  }

  // ---- 记录器包上传与逐片段识别 -------------------------------------------------

  /** Pure parsing for the offline CLI and tests; never touches the database. */
  inspectPacket(bytes: Buffer): LoggerBatchReport {
    return parseLoggerBatch(bytes);
  }

  uploadLoggerPacket(bytes: Buffer): LoggerIngestResult {
    const report = parseLoggerBatch(bytes);
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT packet FROM logger_packets WHERE id=?')
        .get(report.packetId) as { packet: Uint8Array } | undefined;
      if (old) {
        if (!sameDigest(Buffer.from(old.packet), bytes)) {
          throw new DeskFault('conflict', 'logger packet id already belongs to a different packet');
        }
        const stored = this.db.query.prepare('SELECT report_json FROM logger_packets WHERE id=?')
          .get(report.packetId) as { report_json: string };
        const storedReport = JSON.parse(stored.report_json) as LoggerBatchReport;
        return { report: storedReport, repeated: true, storedSegments: 0, duplicateSegments: 0 };
      }
      this.requireBatchRow(report.batchId);
      this.db.query.prepare(`INSERT INTO logger_packets
        (id,batch_id,logger_id,uploaded_at,fingerprint,report_json,packet)
        VALUES(?,?,?,?,?,?,?)`).run(
        report.packetId, report.batchId, report.loggerId, report.uploadedAt,
        report.fingerprint, JSON.stringify(report), bytes,
      );
      const insertIssue = this.db.query.prepare(`INSERT INTO logger_segment_issues
        (packet_id,index_no,segment_id,status,code,message,offset) VALUES(?,?,?,?,?,?,?)`);
      for (const segment of report.segments) {
        if (segment.status === 'valid') {
          continue;
        }
        insertIssue.run(report.packetId, segment.index, segment.segmentId,
          segment.status, segment.code, segment.message, segment.offset);
      }
      const insertSegment = this.db.query.prepare(`INSERT INTO logger_segments
        (segment_id,packet_id,batch_id,logger_id,start_at,end_at,humidity,fingerprint)
        VALUES(?,?,?,?,?,?,?,?)`);
      let storedSegments = 0;
      let duplicateSegments = 0;
      for (const segment of report.segments) {
        if (segment.status !== 'valid' || !segment.segmentId || segment.startAt === null ||
            segment.endAt === null || !segment.fingerprint) {
          continue;
        }
        const existing = this.db.query.prepare(
          'SELECT fingerprint,start_at,end_at,logger_id,batch_id FROM logger_segments WHERE segment_id=?',
        ).get(segment.segmentId) as SegmentRow | undefined;
        if (existing) {
          const same = existing.fingerprint === segment.fingerprint &&
            Number(existing.start_at) === segment.startAt &&
            Number(existing.end_at) === segment.endAt;
          if (!same) {
            throw new DeskFault('conflict',
              `segment ${segment.segmentId} already belongs to different bytes or time range`);
          }
          duplicateSegments += 1;
          continue;
        }
        insertSegment.run(
          segment.segmentId, report.packetId, report.batchId, report.loggerId,
          segment.startAt, segment.endAt, segment.humidity, segment.fingerprint,
        );
        storedSegments += 1;
      }
      return { report, repeated: false, storedSegments, duplicateSegments };
    });
  }

  loggerPacketReport(packetId: string): LoggerBatchReport {
    token(packetId, 'logger packet id');
    const row = this.db.query.prepare('SELECT report_json FROM logger_packets WHERE id=?').get(packetId) as
      { report_json: string } | undefined;
    if (!row) {
      throw new DeskFault('missing', 'logger packet not found');
    }
    return JSON.parse(row.report_json) as LoggerBatchReport;
  }

  loggerPacketBytes(packetId: string): Buffer {
    token(packetId, 'logger packet id');
    const row = this.db.query.prepare('SELECT packet FROM logger_packets WHERE id=?').get(packetId) as
      { packet: Uint8Array } | undefined;
    if (!row) {
      throw new DeskFault('missing', 'logger packet not found');
    }
    return Buffer.from(row.packet);
  }

  // ---- 判定 -------------------------------------------------------------------

  decide(itemId: string, evaluatedAt: number): TransitDecision {
    integer(evaluatedAt, 'evaluation time', 0, MAX_TIME);
    const item = this.requireItemRow(itemId);
    const batch = this.requireBatchRow(item.batch_id);
    const position = this.requirePositionRow(item.position_id);
    const segments = this.db.query.prepare(`SELECT * FROM logger_segments
      WHERE batch_id=? ORDER BY start_at,end_at,segment_id`)
      .all(batch.id) as unknown as SegmentRow[];
    const evidence: StoredSegmentEvidence[] = segments.map(row => ({
      segmentId: row.segment_id,
      loggerId: row.logger_id,
      packetId: row.packet_id,
      startAt: Number(row.start_at),
      endAt: Number(row.end_at),
      fingerprint: row.fingerprint,
      humidity: row.humidity === null ? null : Number(row.humidity),
    }));
    const badSegments: SegmentReport[] = [];
    const packets = this.db.query.prepare('SELECT report_json FROM logger_packets WHERE batch_id=?')
      .all(batch.id) as Array<{ report_json: string }>;
    for (const packet of packets) {
      const report = JSON.parse(packet.report_json) as LoggerBatchReport;
      badSegments.push(...report.segments.filter(segment => segment.status !== 'valid'));
    }
    const reconfirmationRow = this.db.query.prepare(
      'SELECT reviewer,evidence,decided_at AS decidedAt FROM reconfirmations WHERE item_id=?',
    ).get(item.id) as ReconfirmationRecord | undefined;
    return buildDecision({
      itemId: item.id,
      batchId: batch.id,
      positionId: position.id,
      evaluatedAt,
      windowStart: Number(batch.damp_start_at),
      windowEnd: Number(batch.damp_end_at),
      arrivedAt: Number(batch.arrived_at),
      maxContinuousMs: Number(position.max_continuous_ms),
      receiveTimeoutMs: position.receive_timeout_ms === null ? null : Number(position.receive_timeout_ms),
      receiptHumidity: item.receipt_humidity === null ? null : Number(item.receipt_humidity),
      receiptHumidityMax: position.receipt_humidity_max === null ? null : Number(position.receipt_humidity_max),
      segments: evidence,
      badSegments,
      reconfirmation: reconfirmationRow ?? null,
    });
  }

  /** Compute and persist a conclusion snapshot so every staff evaluation leaves a trace. */
  review(itemId: string, evaluatedAt: number): TransitDecision {
    const decision = this.decide(itemId, evaluatedAt);
    this.db.write(() => {
      this.db.query.prepare(`INSERT INTO transit_decisions(item_id,evaluated_at,verdict,report_json)
        VALUES(?,?,?,?)`).run(itemId, evaluatedAt, decision.verdict, JSON.stringify(decision));
      this.log(itemId, `decision-${decision.verdict}`, decision.requiresReconfirmation ? 'reconfirm' : decision.verdict, evaluatedAt);
    });
    return decision;
  }

  recordReconfirmation(itemId: string, input: ReconfirmationInput): TransitDecision {
    token(itemId, 'item id');
    token(input.reviewer, 'reconfirmation reviewer');
    text(input.evidence, 'reconfirmation evidence', EVIDENCE_LIMIT);
    integer(input.decidedAt, 'reconfirmation time', 0, MAX_TIME);
    return this.db.write(() => {
      const item = this.requireItemRow(itemId);
      if (item.acceptance_id) {
        throw new DeskFault('conflict', 'signed item already has a frozen acceptance document');
      }
      const prior = this.db.query.prepare('SELECT reviewer,evidence,decided_at AS decidedAt FROM reconfirmations WHERE item_id=?')
        .get(itemId) as ReconfirmationRecord | undefined;
      if (prior) {
        if (prior.reviewer === input.reviewer && prior.evidence === input.evidence &&
            prior.decidedAt === input.decidedAt) {
          return this.decide(itemId, input.decidedAt);
        }
        throw new DeskFault('conflict', 'a different reconfirmation is already recorded');
      }
      this.db.query.prepare('INSERT INTO reconfirmations(item_id,reviewer,evidence,decided_at) VALUES(?,?,?,?)')
        .run(itemId, input.reviewer, input.evidence, input.decidedAt);
      this.log(itemId, 'reconfirmation-recorded', input.reviewer, input.decidedAt);
      return this.decide(itemId, input.decidedAt);
    });
  }

  // ---- 签收凭据 ---------------------------------------------------------------

  issueAcceptance(request: AcceptanceIssueRequest): { receipt: Buffer; repeated: boolean; document: AcceptanceDocument } {
    for (const [label, value] of [
      ['acceptance id', request.id], ['item id', request.itemId],
      ['signer', request.signer], ['seal', request.seal],
    ] as const) {
      token(value, label);
    }
    integer(request.issuedAt, 'acceptance time', 0, MAX_TIME);
    const requestHash = digest(JSON.stringify([
      request.id, request.itemId, request.signer, request.seal, request.issuedAt,
    ])).toString('hex');
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,receipt,document_json FROM acceptances WHERE id=?')
        .get(request.id) as { request_sha: string; receipt: Uint8Array; document_json: string } | undefined;
      if (old) {
        if (old.request_sha !== requestHash || !(old.receipt instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'acceptance id already identifies a different document');
        }
        return {
          receipt: Buffer.from(old.receipt), repeated: true,
          document: JSON.parse(old.document_json) as AcceptanceDocument,
        };
      }
      const item = this.requireItemRow(request.itemId);
      if (item.acceptance_id) {
        throw new DeskFault('conflict', `item is already signed by acceptance ${item.acceptance_id}`);
      }
      const decision = this.decide(request.itemId, request.issuedAt);
      if (!decision.signable) {
        throw new DeskFault('conflict',
          `item ${request.itemId} cannot be signed: verdict ${decision.verdict} (${decision.reasons
            .filter(reason => reason.severity === 'block')
            .map(reason => reason.code).join(',') || 'not eligible'})`);
      }
      const position = this.requirePositionRow(item.position_id);
      const rule = {
        positionId: position.id,
        maxContinuousMs: Number(position.max_continuous_ms),
        receiveTimeoutMs: position.receive_timeout_ms === null ? null : Number(position.receive_timeout_ms),
        receiptHumidityMax: position.receipt_humidity_max === null ? null : Number(position.receipt_humidity_max),
      };
      const segments = this.proofChain(decision);
      const document: AcceptanceDocument = {
        id: request.id,
        itemId: item.id,
        batchId: decision.batchId,
        signer: request.signer,
        seal: request.seal,
        issuedAt: request.issuedAt,
        evaluatedAt: decision.evaluatedAt,
        verdict: 'accept',
        positionName: position.display_name,
        ...rule,
        ruleFingerprint: ruleFingerprintOf(rule),
        windowStart: decision.coverage.windowStart,
        windowEnd: decision.coverage.windowEnd,
        arrivedAt: decision.deadline.arrivedAt,
        deadlineAt: decision.deadline.deadlineAt,
        coveredMs: decision.coverage.coveredMs,
        gapMs: decision.coverage.gapMs,
        longestContinuousMs: decision.coverage.longestContinuousMs,
        intervals: decision.coverage.merged,
        segments,
        reasons: decision.reasons,
        reconfirmation: decision.reconfirmation,
        receiptHumidity: decision.receiptHumidity,
      };
      const receipt = sealAcceptance(document, this.key);
      this.db.query.prepare(`INSERT INTO acceptances(id,request_sha,item_id,issued_at,receipt,document_json)
        VALUES(?,?,?,?,?,?)`).run(
        request.id, requestHash, item.id, request.issuedAt, receipt, JSON.stringify(document),
      );
      this.db.query.prepare('UPDATE transit_items SET acceptance_id=? WHERE id=?').run(request.id, item.id);
      this.log(item.id, 'acceptance-issued', request.id, request.issuedAt);
      return { receipt, repeated: false, document };
    });
  }

  /** Rebuild the frozen segment proof chain from the stored evidence used by the decision. */
  private proofChain(decision: TransitDecision): AcceptanceSegmentProof[] {
    const rows = this.db.query.prepare(`SELECT segment_id,logger_id,packet_id,start_at,end_at,fingerprint
      FROM logger_segments WHERE batch_id=? ORDER BY start_at,segment_id`)
      .all(decision.batchId) as Array<{
        segment_id: string; logger_id: string; packet_id: string;
        start_at: number; end_at: number; fingerprint: string;
      }>;
    return rows.map(row => ({
      segmentId: row.segment_id,
      loggerId: row.logger_id,
      packetId: row.packet_id,
      startAt: Number(row.start_at),
      endAt: Number(row.end_at),
      fingerprint: row.fingerprint,
    }));
  }

  acceptanceReceipt(id: string): Buffer {
    token(id, 'acceptance id');
    const row = this.db.query.prepare('SELECT receipt FROM acceptances WHERE id=?').get(id) as
      { receipt: Uint8Array } | undefined;
    if (!row || !(row.receipt instanceof Uint8Array)) {
      throw new DeskFault('missing', 'acceptance document not found');
    }
    return Buffer.from(row.receipt);
  }

  acceptanceDocument(id: string): AcceptanceDocument {
    token(id, 'acceptance id');
    const row = this.db.query.prepare('SELECT document_json FROM acceptances WHERE id=?').get(id) as
      { document_json: string } | undefined;
    if (!row) {
      throw new DeskFault('missing', 'acceptance document not found');
    }
    return JSON.parse(row.document_json) as AcceptanceDocument;
  }

  verifyReceipt(bytes: Buffer): AcceptanceDocument {
    return verifyAcceptance(bytes, this.key);
  }

  // ---- 视图与审计 -------------------------------------------------------------

  itemView(id: string, evaluatedAt?: number): {
    item: TransitItemView;
    batch: BatchRow;
    position: PositionInput;
    segments: SegmentRow[];
    packetReports: LoggerBatchReport[];
    badSegments: SegmentReport[];
    reconfirmation: ReconfirmationRecord | null;
    acceptance: { id: string; issuedAt: number } | null;
    decision: TransitDecision | null;
  } {
    token(id, 'item id');
    const itemRow = this.requireItemRow(id);
    const batch = this.requireBatchRow(itemRow.batch_id);
    const position = this.getPosition(itemRow.position_id);
    const segments = this.db.query.prepare('SELECT * FROM logger_segments WHERE batch_id=? ORDER BY start_at,segment_id')
      .all(batch.id) as unknown as SegmentRow[];
    const packetRows = this.db.query.prepare('SELECT report_json FROM logger_packets WHERE batch_id=? ORDER BY id')
      .all(batch.id) as Array<{ report_json: string }>;
    const packetReports = packetRows.map(row => JSON.parse(row.report_json) as LoggerBatchReport);
    const badSegments = packetReports.flatMap(report => report.segments.filter(segment => segment.status !== 'valid'));
    const reconfirmation = this.db.query.prepare(
      'SELECT reviewer,evidence,decided_at AS decidedAt FROM reconfirmations WHERE item_id=?',
    ).get(id) as ReconfirmationRecord | undefined;
    const acceptanceRow = this.db.query.prepare('SELECT id,issued_at AS issuedAt FROM acceptances WHERE item_id=?')
      .get(id) as { id: string; issuedAt: number } | undefined;
    return {
      item: this.mapItem(itemRow),
      batch,
      position,
      segments,
      packetReports,
      badSegments,
      reconfirmation: reconfirmation ?? null,
      acceptance: acceptanceRow ?? null,
      decision: evaluatedAt === undefined ? null : this.decide(id, evaluatedAt),
    };
  }

  history(itemId: string, after: number, limit: number): TransitEvent[] {
    integer(after, 'history cursor', 0, Number.MAX_SAFE_INTEGER);
    integer(limit, 'history limit', 1, 200);
    this.requireItemRow(itemId);
    return this.db.query.prepare(`SELECT sequence,action,reference,action_time AS time
      FROM transit_actions WHERE item_id=? AND sequence>? ORDER BY sequence LIMIT ?`)
      .all(itemId, after, limit) as unknown as TransitEvent[];
  }

  private log(itemId: string, action: string, reference: string, time: number): void {
    this.db.query.prepare('INSERT INTO transit_actions(item_id,action,reference,action_time) VALUES(?,?,?,?)')
      .run(itemId, action, reference, time);
  }

  private requireItemRow(id: string): ItemRow {
    const row = this.db.query.prepare('SELECT * FROM transit_items WHERE id=?').get(id) as ItemRow | undefined;
    if (!row) {
      throw new DeskFault('missing', 'transit item is not registered');
    }
    return row;
  }

  private requireBatchRow(id: string): BatchRow {
    const row = this.db.query.prepare('SELECT * FROM transit_batches WHERE id=?').get(id) as BatchRow | undefined;
    if (!row) {
      throw new DeskFault('missing', 'transit batch is not registered');
    }
    return row;
  }

  private requirePositionRow(id: string): PositionRow {
    const row = this.db.query.prepare('SELECT * FROM positions WHERE id=?').get(id) as PositionRow | undefined;
    if (!row) {
      throw new DeskFault('missing', 'storage position rule is not registered');
    }
    return row;
  }
}
