import type { SegmentReport } from '../protocol/logger.js';
import { coverageForWindow, type Interval } from './intervals.js';

/**
 * 入库判定。三种工作人员处置结论：
 *  - accept      可以签收：连续暴露未超仓位上限、关键区间全部被有效记录证明、
 *                接收时限未过（或过期后已有合格重新确认）。
 *  - supplement  需要补证：关键区间存在证明缺口、存在未解决的损坏/矛盾片段影响
 *                证明力，或已过接收时限尚待重新确认。
 *  - dispose     留待处置：有效记录已证明连续暴露超过仓位允许上限（更严重，
 *                优先于补证类问题）。
 *
 * 收件点的单个湿度读数只作为附带信息，永远不能把上述硬性结论翻转为签收。
 */

export type Verdict = 'accept' | 'supplement' | 'dispose';

export type ReasonCode =
  | 'continuous-exposure-exceeded'
  | 'within-exposure-limit'
  | 'coverage-gap'
  | 'evidence-complete'
  | 'damaged-segment'
  | 'contradictory-segment'
  | 'deadline-expired'
  | 'deadline-reconfirmed'
  | 'deadline-ok'
  | 'receipt-humidity-above-max';

export type ReasonSeverity = 'block' | 'info' | 'warn';

export interface DecisionReason {
  code: ReasonCode;
  severity: ReasonSeverity;
  detail: string;
  scope?: string;
}

export interface StoredSegmentEvidence {
  segmentId: string;
  loggerId: string;
  packetId: string;
  startAt: number;
  endAt: number;
  fingerprint: string;
  humidity: number | null;
}

export interface ReconfirmationRecord {
  reviewer: string;
  evidence: string;
  decidedAt: number;
}

export interface ReceiptHumidityView {
  value: number;
  max: number | null;
  normal: boolean;
}

export interface DeadlineView {
  arrivedAt: number;
  receiveTimeoutMs: number | null;
  deadlineAt: number | null;
  evaluatedAt: number;
  expired: boolean;
  reconfirmed: boolean;
  reconfirmationAt: number | null;
}

export interface CoverageView {
  windowStart: number;
  windowEnd: number;
  windowMs: number;
  maxContinuousMs: number;
  merged: Interval[];
  gaps: Interval[];
  coveredMs: number;
  gapMs: number;
  longestContinuousMs: number;
  longestRun: Interval | null;
  segmentCount: number;
  /** 未参与并集计算的损坏/矛盾片段（单独可识别）。 */
  badSegments: SegmentReport[];
}

export interface TransitDecision {
  itemId: string;
  batchId: string;
  positionId: string;
  evaluatedAt: number;
  verdict: Verdict;
  signable: boolean;
  /** 过了接收时限且没有合格重新确认时为 true，提示工作人员先重新确认。 */
  requiresReconfirmation: boolean;
  reasons: DecisionReason[];
  coverage: CoverageView;
  deadline: DeadlineView;
  receiptHumidity: ReceiptHumidityView | null;
  reconfirmation: ReconfirmationRecord | null;
}

export interface DecisionInput {
  itemId: string;
  batchId: string;
  positionId: string;
  evaluatedAt: number;
  windowStart: number;
  windowEnd: number;
  arrivedAt: number;
  maxContinuousMs: number;
  receiveTimeoutMs: number | null;
  receiptHumidity: number | null;
  receiptHumidityMax: number | null;
  segments: readonly StoredSegmentEvidence[];
  badSegments: readonly SegmentReport[];
  reconfirmation: ReconfirmationRecord | null;
}

export function buildDecision(input: DecisionInput): TransitDecision {
  const coverage = coverageForWindow(
    { start: input.windowStart, end: input.windowEnd },
    input.segments.map(segment => ({ start: segment.startAt, end: segment.endAt })),
  );
  const reasons: DecisionReason[] = [];
  let dispose = false;
  let blocking = false;

  const longest = coverage.longest;
  if (coverage.longestMs > input.maxContinuousMs) {
    dispose = true;
    blocking = true;
    const reason: DecisionReason = {
      code: 'continuous-exposure-exceeded',
      severity: 'block',
      detail: `有效记录证明最长连续潮湿暴露为 ${coverage.longestMs}ms，超过仓位 ${input.positionId} 允许的 ${input.maxContinuousMs}ms`,
    };
    if (longest) {
      reason.scope = `${longest.start}-${longest.end}`;
    }
    reasons.push(reason);
  } else {
    reasons.push({
      code: 'within-exposure-limit',
      severity: 'info',
      detail: `最长连续潮湿暴露 ${coverage.longestMs}ms，未超过仓位允许的 ${input.maxContinuousMs}ms`,
    });
  }

  if (coverage.gaps.length > 0) {
    blocking = true;
    reasons.push({
      code: 'coverage-gap',
      severity: 'block',
      scope: coverage.gaps.map(gap => `${gap.start}-${gap.end}`).join(','),
      detail: `关键潮湿区间 ${input.windowStart}-${input.windowEnd} 内有 ${coverage.gaps.length} 段、合计 ${coverage.gapMs}ms 没有有效记录覆盖，关键区间无法证明`,
    });
  } else {
    reasons.push({
      code: 'evidence-complete',
      severity: 'info',
      detail: `关键潮湿区间 ${input.windowStart}-${input.windowEnd} 已被有效记录的并集完整覆盖（共 ${coverage.coveredMs}ms）`,
    });
  }

  for (const bad of input.badSegments) {
    const code: ReasonCode = bad.status === 'corrupt' ? 'damaged-segment' : 'contradictory-segment';
    reasons.push({
      code,
      severity: 'warn',
      scope: bad.segmentId ?? `frame#${bad.index}`,
      detail: `片段 ${bad.segmentId ?? `#${bad.index}`} 被单独识别为${bad.status === 'corrupt' ? '字节损坏' : '时间信息矛盾'}：${bad.message}`,
    });
  }

  const deadlineAt = input.receiveTimeoutMs === null
    ? null
    : input.arrivedAt + input.receiveTimeoutMs;
  const expired = deadlineAt !== null && input.evaluatedAt > deadlineAt;
  const reconfirmation = input.reconfirmation;
  const reconfirmed = Boolean(
    deadlineAt !== null && reconfirmation &&
    reconfirmation.decidedAt <= input.evaluatedAt &&
    reconfirmation.decidedAt >= deadlineAt,
  );
  if (deadlineAt !== null) {
    if (expired && !reconfirmed) {
      blocking = true;
      reasons.push({
        code: 'deadline-expired',
        severity: 'block',
        scope: String(deadlineAt),
        detail: `评估时刻 ${input.evaluatedAt} 已过仓位 ${input.positionId} 的接收时限 ${deadlineAt}（抵达 ${input.arrivedAt} + 时限 ${input.receiveTimeoutMs}ms），湿度判断即使通过也须重新确认`,
      });
    } else if (reconfirmed && reconfirmation) {
      reasons.push({
        code: 'deadline-reconfirmed',
        severity: 'info',
        scope: String(reconfirmation.decidedAt),
        detail: `接收时限 ${deadlineAt} 过后，复核员 ${reconfirmation.reviewer} 已于 ${reconfirmation.decidedAt} 完成重新确认`,
      });
    } else {
      reasons.push({
        code: 'deadline-ok',
        severity: 'info',
        detail: `评估时刻 ${input.evaluatedAt} 在仓位接收时限 ${deadlineAt} 之内`,
      });
    }
  }

  let receiptHumidity: ReceiptHumidityView | null = null;
  if (input.receiptHumidity !== null) {
    const normal = input.receiptHumidityMax === null || input.receiptHumidity <= input.receiptHumidityMax;
    receiptHumidity = { value: input.receiptHumidity, max: input.receiptHumidityMax, normal };
    if (!normal && input.receiptHumidityMax !== null) {
      reasons.push({
        code: 'receipt-humidity-above-max',
        severity: 'warn',
        detail: `收件点抵达读数 ${input.receiptHumidity} 高于仓位参考上限 ${input.receiptHumidityMax}；该单点读数不能替代潮湿区驻留依据`,
      });
    }
  }

  const verdict: Verdict = dispose ? 'dispose' : blocking ? 'supplement' : 'accept';

  return {
    itemId: input.itemId,
    batchId: input.batchId,
    positionId: input.positionId,
    evaluatedAt: input.evaluatedAt,
    verdict,
    signable: verdict === 'accept',
    requiresReconfirmation: reasons.some(reason => reason.code === 'deadline-expired'),
    reasons,
    coverage: {
      windowStart: coverage.windowStart,
      windowEnd: coverage.windowEnd,
      windowMs: coverage.windowMs,
      maxContinuousMs: input.maxContinuousMs,
      merged: coverage.merged,
      gaps: coverage.gaps,
      coveredMs: coverage.coveredMs,
      gapMs: coverage.gapMs,
      longestContinuousMs: coverage.longestMs,
      longestRun: coverage.longest,
      segmentCount: input.segments.length,
      badSegments: [...input.badSegments],
    },
    deadline: {
      arrivedAt: input.arrivedAt,
      receiveTimeoutMs: input.receiveTimeoutMs,
      deadlineAt,
      evaluatedAt: input.evaluatedAt,
      expired,
      reconfirmed,
      reconfirmationAt: reconfirmation?.decidedAt ?? null,
    },
    receiptHumidity,
    reconfirmation,
  };
}
