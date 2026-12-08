import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  acceptanceAlpha,
  damagedLog1Packet,
  encodedLog2,
  encodedLog3,
  reconfirmLate,
  setupTransit,
  transitKey,
} from './transit-scenario.js';
import { verifyAcceptance } from '../src/transit/acceptance.js';

const mainJs = fileURLToPath(new URL('../src/main.js', import.meta.url));

function line(title: string, value: unknown): void {
  console.log(`\n== ${title} ==`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(process.execPath, [mainJs, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    throw new Error(`CLI ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

async function main(): Promise<void> {
  const desk = setupTransit();
  const dir = await mkdtemp(join(tmpdir(), 'transit-rehearsal-'));
  try {
    // 1) 第一台记录器包：重叠覆盖之外，含一条字节损坏片段和一条时间倒挂片段。
    const packet1 = damagedLog1Packet();
    const ingest1 = desk.transit.uploadLoggerPacket(packet1);
    line('1. 上传 PKT-LOG1（含损坏/矛盾片段，逐片段识别）', {
      packetId: ingest1.report.packetId,
      counts: {
        valid: ingest1.report.validCount,
        corrupt: ingest1.report.corruptCount,
        contradictory: ingest1.report.contradictoryCount,
      },
      fragments: ingest1.report.segments.map(s => ({
        index: s.index, segmentId: s.segmentId, status: s.status, code: s.code,
      })),
    });
    assert.equal(ingest1.report.corruptCount, 1);
    assert.equal(ingest1.report.contradictoryCount, 1);

    // 2) 第二台记录器与第一台重叠覆盖，中间仍剩 [1300,1400] 缺口。
    desk.transit.uploadLoggerPacket(encodedLog2());
    const first = desk.transit.decide('ITEM-ALPHA', 1800);
    line('2. ITEM-ALPHA 首次判定（按 POS-DRY 仓位规则，at=1800）', {
      verdict: first.verdict,
      signable: first.signable,
      gaps: first.coverage.gaps,
      merged: first.coverage.merged,
      longestContinuousMs: first.coverage.longestContinuousMs,
      reasons: first.reasons.map(r => ({ code: r.code, severity: r.severity })),
    });
    assert.equal(first.verdict, 'supplement');
    assert.deepEqual(first.coverage.gaps, [{ start: 1300, end: 1400 }]);

    // 3) 同批另一件分到更严的隔离仓位：已证明的超长连续暴露 → 留待处置；
    //    收件点湿度读数 10 完全正常也不能翻案。
    const over = desk.transit.decide('ITEM-OVER', 1800);
    line('3. ITEM-OVER 按 POS-CELL 判定（收件点读数正常仍处置）', {
      verdict: over.verdict,
      receiptHumidity: over.receiptHumidity,
      longestContinuousMs: over.coverage.longestContinuousMs,
      maxContinuousMs: over.coverage.maxContinuousMs,
      blocking: over.reasons.filter(r => r.severity === 'block').map(r => r.code),
    });
    assert.equal(over.verdict, 'dispose');
    assert.equal(over.receiptHumidity?.normal, true);

    // 4) 第三台断开的记录器晚些补交，桥接缺口；重叠区间按并集只算一次。
    const backfill = desk.transit.uploadLoggerPacket(encodedLog3());
    const updated = desk.transit.review('ITEM-ALPHA', 2100);
    line('4. LOG-3 晚交后 ITEM-ALPHA 结论更新（未签收）', {
      backfillStored: backfill.storedSegments,
      verdict: updated.verdict,
      mergedUnion: updated.coverage.merged,
      unionDwellMs: updated.coverage.coveredMs,
      longestContinuousMs: updated.coverage.longestContinuousMs,
      ruleMaxContinuousMs: updated.coverage.maxContinuousMs,
      naiveFragmentSumMs: 770,
    });
    assert.equal(updated.verdict, 'accept');
    assert.deepEqual(updated.coverage.merged, [{ start: 1000, end: 1600 }]);

    // 5) 限时仓位的 ITEM-LATE 已过接收时限：湿度/暴露都通过仍须重新确认。
    const lateBefore = desk.transit.decide('ITEM-LATE', 2000);
    line('5. ITEM-LATE 过接收时限（POS-STRICT 时限 200ms，deadline=1900）', {
      verdict: lateBefore.verdict,
      requiresReconfirmation: lateBefore.requiresReconfirmation,
      deadline: lateBefore.deadline,
    });
    assert.equal(lateBefore.verdict, 'supplement');
    const confirmed = desk.transit.recordReconfirmation('ITEM-LATE', reconfirmLate);
    line('5b. 入库主管重新确认后', { verdict: confirmed.verdict, reconfirmed: confirmed.deadline.reconfirmed });
    assert.equal(confirmed.verdict, 'accept');

    // 6) 对 ITEM-ALPHA 签发不可变签收凭据，凭据固化当时的时间窗、并集区间、
    //    片段指纹链与仓位规则快照。
    const issued = desk.transit.issueAcceptance(acceptanceAlpha);
    const document = verifyAcceptance(issued.receipt, transitKey);
    line('6. 签发 ACC-ALPHA-1 并离线验签（库内直接复核）', {
      id: document.id,
      itemId: document.itemId,
      positionId: document.positionId,
      positionName: document.positionName,
      signer: document.signer,
      issuedAt: document.issuedAt,
      rule: {
        maxContinuousMs: document.maxContinuousMs,
        receiveTimeoutMs: document.receiveTimeoutMs,
        ruleFingerprint: document.ruleFingerprint,
      },
      window: { start: document.windowStart, end: document.windowEnd, deadlineAt: document.deadlineAt },
      unionIntervals: document.intervals,
      proofSegments: document.segments.map(s => `${s.segmentId}@${s.loggerId}[${s.startAt}-${s.endAt}]`),
    });
    assert.equal(document.segments.length, 5);

    // 7) 落盘后用 CLI 在离线环境复核：逐片段检查记录器包、用 DESK_KEY 核验签收单。
    const loggerFile = join(dir, 'logger-packet.bin');
    const receiptFile = join(dir, 'acceptance.bin');
    await writeFile(loggerFile, packet1);
    await writeFile(receiptFile, issued.receipt);
    const cliReport = JSON.parse(runCli(['inspect-logger', loggerFile])) as {
      corruptCount: number; contradictoryCount: number; validCount: number;
    };
    const cliDoc = JSON.parse(runCli(['verify-acceptance', receiptFile], {
      DESK_KEY: transitKey.toString('hex'),
    })) as { id: string; positionId: string };
    line('7. 离线 CLI 复核结果', { cliReport, cliDoc, artifactsDir: dir });
    assert.equal(cliReport.corruptCount, 1);
    assert.equal(cliReport.contradictoryCount, 1);
    assert.equal(cliDoc.id, 'ACC-ALPHA-1');

    // 8) 重放同一签收请求返回完全相同的字节。
    const replay = desk.transit.issueAcceptance(acceptanceAlpha);
    assert.equal(replay.repeated, true);
    assert.deepEqual(replay.receipt, issued.receipt);

    console.log('\nDEMO COMPLETE: 重叠并集去重、缺口补证、损坏片段单独识别、补交更新、'
      + '超时重新确认、三类处置与离线凭据复核均已演示。');
  } finally {
    desk.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
