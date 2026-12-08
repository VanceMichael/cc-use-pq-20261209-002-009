import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

import { coverageForWindow, mergeIntervals } from '../src/transit/intervals.js';
import {
  encodeLoggerBatch,
  parseLoggerBatch,
  LOGGER_MAX_PACKET,
} from '../src/protocol/logger.js';
import { DeskFault, digest } from '../src/protocol/format.js';
import { verifyAcceptance } from '../src/transit/acceptance.js';
import { createDeskServer } from '../src/desk/server.js';
import { CollectionDesk } from '../src/desk/desk.js';
import {
  acceptanceAlpha,
  batch,
  damagedLog1Packet,
  encodedFixA3,
  encodedLog1,
  encodedLog2,
  encodedLog3,
  packetLog1,
  reconfirmLate,
  setupTransit,
  transitKey,
} from '../examples/transit-scenario.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

function fixture(t: TestContext): CollectionDesk {
  const desk = setupTransit();
  t.after(() => desk.close());
  return desk;
}

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'transit-desk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function httpServer(t: TestContext) {
  const desk = fixture(t);
  const listener = createDeskServer(desk);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = (listener.address() as AddressInfo).port;
  t.after(async () => {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
  });
  const url = `http://127.0.0.1:${port}`;
  const get = (path: string) => fetch(url + path);
  const postJson = (path: string, data: unknown) => fetch(url + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  const upload = (data: Buffer) => fetch(url + '/logger-packets', {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
  });
  return { desk, get, postJson, upload, url };
}

// ---- interval union ----------------------------------------------------------

test('overlapping and touching intervals merge into one union and never double count', () => {
  const merged = mergeIntervals([
    { start: 1000, end: 1250 },
    { start: 1150, end: 1300 },
    { start: 1290, end: 1410 },
    { start: 1400, end: 1600 },
  ]);
  assert.deepEqual(merged, [{ start: 1000, end: 1600 }]);
  const coverage = coverageForWindow({ start: 1000, end: 1600 }, [
    { start: 1000, end: 1250 },
    { start: 1450, end: 1600 },
    { start: 1150, end: 1300 },
    { start: 1400, end: 1500 },
    { start: 1290, end: 1410 },
  ]);
  assert.equal(coverage.coveredMs, 600);
  assert.equal(coverage.longestMs, 600);
  assert.equal(coverage.gapMs, 0);
  assert.equal(coverage.complete, true);
  // Naive sum of the five fragment lengths is 770; the union is 600.
  assert.equal([250, 150, 150, 100, 120].reduce((a, b) => a + b, 0), 770);
});

test('uncovered key stretches become explicit gaps and clipping ignores outside ranges', () => {
  const coverage = coverageForWindow({ start: 1000, end: 1600 }, [
    { start: 900, end: 1260 },
    { start: 1480, end: 1700 },
  ]);
  assert.deepEqual(coverage.merged, [{ start: 1000, end: 1260 }, { start: 1480, end: 1600 }]);
  assert.deepEqual(coverage.gaps, [{ start: 1260, end: 1480 }]);
  assert.equal(coverage.gapMs, 220);
  assert.equal(coverage.longestMs, 260);
  assert.equal(coverage.complete, false);
});

// ---- logger protocol ---------------------------------------------------------

test('logger batch round trip preserves identity, times, humidity and fingerprints', () => {
  const packet = encodedLog1();
  const report = parseLoggerBatch(packet);
  assert.equal(report.packetId, packetLog1.packetId);
  assert.equal(report.batchId, 'BATCH-7');
  assert.equal(report.loggerId, 'LOG-1');
  assert.equal(report.uploadedAt, 1650);
  assert.equal(report.fingerprint, digest(packet).toString('hex'));
  assert.equal(report.segments.length, 4);
  const first = report.segments[0]!;
  assert.equal(first.status, 'valid');
  assert.equal(first.segmentId, 'SEG-A1');
  assert.equal(first.startAt, 1000);
  assert.equal(first.endAt, 1250);
  assert.equal(first.humidity, 180);
  assert.match(first.fingerprint ?? '', /^[a-f0-9]{64}$/);
  assert.equal(report.validCount, 3);
  assert.equal(report.contradictoryCount, 1);
  assert.equal(report.corruptCount, 0);
  const reversed = report.segments[3]!;
  assert.equal(reversed.status, 'contradictory');
  assert.equal(reversed.code, 'reversed-interval');
});

test('a corrupted frame is identified individually while sibling frames stay valid', () => {
  const damaged = damagedLog1Packet();
  const report = parseLoggerBatch(damaged);
  assert.equal(report.corruptCount, 1);
  assert.equal(report.contradictoryCount, 1);
  assert.equal(report.validCount, 2);
  const bad = report.segments[2]!;
  assert.equal(bad.status, 'corrupt');
  assert.equal(bad.code, 'checksum');
  // The id field lies outside the flipped time byte and is recovered best effort.
  assert.equal(bad.segmentId, 'SEG-A3');
  assert.equal(report.segments[0]!.status, 'valid');
  assert.equal(report.segments[1]!.status, 'valid');
  assert.equal(report.segments[3]!.status, 'contradictory');
});

test('container-level damage and bad declarations are rejected as domain faults', () => {
  assert.throws(() => parseLoggerBatch(Buffer.alloc(LOGGER_MAX_PACKET + 1)), (error: unknown) =>
    error instanceof DeskFault && error.code === 'too-large');
  assert.throws(() => parseLoggerBatch(Buffer.from('NOPE' + '0'.repeat(20))), /identifier/);
  const packet = Buffer.from(encodedLog1());
  packet[4] = 2;
  assert.throws(() => parseLoggerBatch(packet), /version/);
  const truncated = encodedLog1().subarray(0, 30);
  assert.throws(() => parseLoggerBatch(truncated), /truncated|identifier|length/);
  assert.throws(() => encodeLoggerBatch({ ...packetLog1, segments: [] }), /segment count/);
  assert.throws(() => encodeLoggerBatch({ ...packetLog1, packetId: 'bad id' }), /valid identifier/);
});

// ---- registration and decision lifecycle -------------------------------------

test('position, batch and item registration enforce references and time order', t => {
  const desk = fixture(t);
  assert.throws(() => desk.transit.registerPosition({
    id: 'POS-DRY', displayName: '重复仓位', maxContinuousMs: 10,
    receiveTimeoutMs: null, receiptHumidityMax: null,
  }), /already registered/);
  assert.throws(() => desk.transit.registerBatch({
    ...batch, id: 'BATCH-BAD', dampStartAt: 1600, dampEndAt: 1000,
  }), /humid-zone window/);
  assert.throws(() => desk.transit.registerBatch({ ...batch, id: 'BATCH-7' }), /already registered/);
  assert.throws(() => desk.transit.registerItem({
    id: 'ITEM-X', label: 'x', batchId: 'NO-BATCH', positionId: 'POS-DRY', receiptHumidity: null,
  }), /not registered/);
  assert.throws(() => desk.transit.registerItem({
    id: 'ITEM-X', label: 'x', batchId: 'BATCH-7', positionId: 'NO-POS', receiptHumidity: null,
  }), /not registered/);
  assert.deepEqual(desk.transit.listPositions().map(p => p.id).sort(), ['POS-CELL', 'POS-DRY', 'POS-STRICT']);
  assert.deepEqual(desk.transit.listItems().map(i => i.id), ['ITEM-ALPHA', 'ITEM-LATE', 'ITEM-OVER']);
});

test('overlapping logs are unioned, gaps force supplement, and bad fragments stay identifiable', t => {
  const desk = fixture(t);
  const first = desk.transit.uploadLoggerPacket(damagedLog1Packet());
  assert.equal(first.repeated, false);
  assert.equal(first.storedSegments, 2);
  assert.equal(first.report.corruptCount, 1);
  assert.equal(first.report.contradictoryCount, 1);
  const second = desk.transit.uploadLoggerPacket(encodedLog2());
  assert.equal(second.storedSegments, 2);

  const decision = desk.transit.decide('ITEM-ALPHA', 1800);
  assert.equal(decision.verdict, 'supplement');
  assert.equal(decision.signable, false);
  assert.deepEqual(decision.coverage.gaps, [{ start: 1300, end: 1400 }]);
  assert.equal(decision.coverage.longestContinuousMs, 300);
  assert.equal(decision.coverage.coveredMs, 500);
  assert.ok(decision.reasons.some(r => r.code === 'coverage-gap' && r.severity === 'block'));
  assert.ok(decision.reasons.some(r => r.code === 'damaged-segment'));
  assert.ok(decision.reasons.some(r => r.code === 'contradictory-segment'));
  assert.equal(decision.coverage.badSegments.length, 2);

  const view = desk.transit.itemView('ITEM-ALPHA', 1800);
  assert.equal(view.decision?.verdict, 'supplement');
  assert.equal(view.badSegments.length, 2);
  assert.equal(view.segments.length, 4);
});

test('proven over-exposure sends a normal-receipt item to disposition', t => {
  const desk = fixture(t);
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  desk.transit.uploadLoggerPacket(encodedLog2());
  const decision = desk.transit.decide('ITEM-OVER', 1800);
  assert.equal(decision.verdict, 'dispose');
  assert.equal(decision.signable, false);
  assert.ok(decision.reasons.some(r => r.code === 'continuous-exposure-exceeded'));
  // The receipt-point reading is normal and must not rescue the item.
  assert.deepEqual(decision.receiptHumidity, { value: 10, max: 300, normal: true });
  assert.throws(() => desk.transit.issueAcceptance({
    id: 'ACC-OVER', itemId: 'ITEM-OVER', signer: 'WH-1', seal: 'S', issuedAt: 1800,
  }), /cannot be signed.*dispose/);
});

test('deadline expiry requires reconfirmation; a recorded reconfirmation cures it after coverage is complete', t => {
  const desk = fixture(t);
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  desk.transit.uploadLoggerPacket(encodedLog2());
  desk.transit.uploadLoggerPacket(encodedLog3());

  const late = desk.transit.decide('ITEM-LATE', 2000);
  assert.equal(late.deadline.deadlineAt, 1900);
  assert.equal(late.deadline.expired, true);
  assert.equal(late.requiresReconfirmation, true);
  assert.equal(late.verdict, 'supplement');
  assert.ok(late.reasons.some(r => r.code === 'deadline-expired'));

  const confirmed = desk.transit.recordReconfirmation('ITEM-LATE', reconfirmLate);
  assert.equal(confirmed.verdict, 'accept');
  assert.equal(confirmed.deadline.reconfirmed, true);
  assert.equal(confirmed.reconfirmation?.reviewer, 'WH-LEAD');

  // Idempotent matching replay; divergent reconfirmation is rejected.
  const replay = desk.transit.recordReconfirmation('ITEM-LATE', reconfirmLate);
  assert.equal(replay.verdict, 'accept');
  assert.throws(() => desk.transit.recordReconfirmation('ITEM-LATE', {
    ...reconfirmLate, evidence: '另一种结论',
  }), /different reconfirmation/);

  // The reconfirmation basis is frozen into the signed document for offline review.
  const lateIssued = desk.transit.issueAcceptance({
    id: 'ACC-LATE-1', itemId: 'ITEM-LATE', signer: 'WH-CLERK-2', seal: 'SEAL-LATE', issuedAt: 2060,
  });
  const lateDoc = verifyAcceptance(lateIssued.receipt, transitKey);
  assert.equal(lateDoc.id, 'ACC-LATE-1');
  assert.equal(lateDoc.positionId, 'POS-STRICT');
  assert.equal(lateDoc.deadlineAt, 1900);
  assert.equal(lateDoc.reconfirmation?.reviewer, 'WH-LEAD');
  assert.equal(lateDoc.reconfirmation?.decidedAt, 2050);
  assert.match(lateDoc.reconfirmation?.evidence ?? '', /重新确认/);

  // Once signed, no further reconfirmation can mutate the frozen basis.
  assert.throws(() => desk.transit.recordReconfirmation('ITEM-LATE', reconfirmLate), /frozen acceptance/);
});

test('a correct late backfill updates the unsigned conclusion and overlap is not double counted', t => {
  const desk = fixture(t);
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  desk.transit.uploadLoggerPacket(encodedLog2());
  assert.equal(desk.transit.decide('ITEM-ALPHA', 1800).verdict, 'supplement');

  const backfill = desk.transit.uploadLoggerPacket(encodedLog3());
  assert.equal(backfill.storedSegments, 1);
  const reviewed = desk.transit.review('ITEM-ALPHA', 2100);
  assert.equal(reviewed.verdict, 'accept');
  assert.deepEqual(reviewed.coverage.merged, [{ start: 1000, end: 1600 }]);
  assert.equal(reviewed.coverage.coveredMs, 600);
  assert.equal(reviewed.coverage.longestContinuousMs, 600);
  // Five fragment lengths sum to 770 (with overlaps); the policy limit 720 applies to union continuity.
  assert.ok(600 <= 720 && 770 > 720);
  const events = desk.transit.history('ITEM-ALPHA', 0, 50).map(event => event.action);
  assert.ok(events.includes('item-registered'));
  assert.ok(events.some(action => action.startsWith('decision-accept')));
});

test('a correctly resubmitted damaged fragment closes the proof without the third logger', t => {
  const desk = fixture(t);
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  const before = desk.transit.decide('ITEM-ALPHA', 1800);
  assert.equal(before.verdict, 'supplement');
  const fix = desk.transit.uploadLoggerPacket(encodedFixA3());
  assert.equal(fix.storedSegments, 1);
  assert.equal(fix.duplicateSegments, 0);
  const after = desk.transit.decide('ITEM-ALPHA', 1800);
  assert.equal(after.verdict, 'accept');
  assert.deepEqual(after.coverage.merged, [{ start: 1000, end: 1600 }]);
});

test('byte-exact packet retry is idempotent and same id with different bytes is rejected', t => {
  const desk = fixture(t);
  const bytes = damagedLog1Packet();
  const first = desk.transit.uploadLoggerPacket(bytes);
  const second = desk.transit.uploadLoggerPacket(Buffer.from(bytes));
  assert.equal(second.repeated, true);
  assert.deepEqual(second.report, first.report);
  const different = encodeLoggerBatch({ ...packetLog1, segments: [packetLog1.segments[0]!] });
  assert.throws(() => desk.transit.uploadLoggerPacket(different), /different packet/);
  // A segment id reused with different data is a register conflict.
  desk.transit.uploadLoggerPacket(encodedLog2());
  const clash = encodeLoggerBatch({
    packetId: 'PKT-CLASH', batchId: 'BATCH-7', loggerId: 'LOG-2', uploadedAt: 1700,
    segments: [{ segmentId: 'SEG-B1', startAt: 1150, endAt: 1299 }],
  });
  assert.throws(() => desk.transit.uploadLoggerPacket(clash), /different bytes or time range/);
});

// ---- signed acceptance documents ---------------------------------------------

async function signedAlpha(t: TestContext, desk: CollectionDesk) {
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  desk.transit.uploadLoggerPacket(encodedLog2());
  desk.transit.uploadLoggerPacket(encodedLog3());
  const issued = desk.transit.issueAcceptance(acceptanceAlpha);
  assert.equal(issued.repeated, false);
  return issued;
}

test('signing freezes the time and position basis and the document verifies offline', async t => {
  const desk = fixture(t);
  const issued = await signedAlpha(t, desk);
  const doc = verifyAcceptance(issued.receipt, transitKey);
  assert.equal(doc.id, 'ACC-ALPHA-1');
  assert.equal(doc.itemId, 'ITEM-ALPHA');
  assert.equal(doc.batchId, 'BATCH-7');
  assert.equal(doc.positionId, 'POS-DRY');
  assert.equal(doc.signer, 'WH-CLERK-1');
  assert.equal(doc.seal, 'SEAL-WH-07');
  assert.equal(doc.issuedAt, 2150);
  assert.equal(doc.evaluatedAt, 2150);
  assert.equal(doc.maxContinuousMs, 720);
  assert.equal(doc.receiveTimeoutMs, 600);
  assert.equal(doc.deadlineAt, 2300);
  assert.equal(doc.ruleFingerprint, desk.transit.acceptanceDocument('ACC-ALPHA-1').ruleFingerprint);
  assert.deepEqual(doc.intervals, [{ start: 1000, end: 1600 }]);
  assert.deepEqual(doc.segments.map(proof => proof.segmentId).sort(),
    ['SEG-A1', 'SEG-A2', 'SEG-B1', 'SEG-B2', 'SEG-C1']);
  assert.ok(doc.segments.every(proof => /^[a-f0-9]{64}$/.test(proof.fingerprint)));
  assert.equal(doc.receiptHumidity?.value, 120);
  assert.equal(doc.receiptHumidity?.normal, true);
  assert.ok(doc.reasons.some(reason => reason.code === 'evidence-complete'));

  // Retry returns the identical bytes; a different request for the same item is refused.
  const retry = desk.transit.issueAcceptance(acceptanceAlpha);
  assert.equal(retry.repeated, true);
  assert.deepEqual(retry.receipt, issued.receipt);
  assert.throws(() => desk.transit.issueAcceptance({ ...acceptanceAlpha, id: 'ACC-ALPHA-2' }),
    /already signed/);

  // Signature and envelope tampering are detected with the wrong or altered key/bytes.
  assert.throws(() => verifyAcceptance(issued.receipt, Buffer.alloc(32, 1)), /could not be verified/);
  const tampered = Buffer.from(issued.receipt);
  tampered[tampered.length - 1]! ^= 0x01;
  assert.throws(() => verifyAcceptance(tampered, transitKey), /could not be verified/);
  assert.deepEqual(desk.transit.acceptanceReceipt('ACC-ALPHA-1'), issued.receipt);
});

test('later backfill cannot alter an already signed document; unsigned items stay updatable', async t => {
  const desk = fixture(t);
  const issued = await signedAlpha(t, desk);
  const before = desk.transit.acceptanceReceipt('ACC-ALPHA-1');
  // New evidence arrives after signing; the stored credential bytes remain frozen.
  const extra = encodeLoggerBatch({
    packetId: 'PKT-LATE-4', batchId: 'BATCH-7', loggerId: 'LOG-4', uploadedAt: 2400,
    segments: [{ segmentId: 'SEG-D1', startAt: 1000, endAt: 1600 }],
  });
  desk.transit.uploadLoggerPacket(extra);
  assert.deepEqual(desk.transit.acceptanceReceipt('ACC-ALPHA-1'), before);
  const doc = verifyAcceptance(desk.transit.acceptanceReceipt('ACC-ALPHA-1'), transitKey);
  assert.equal(doc.segments.length, 5);
  assert.deepEqual(doc.intervals, [{ start: 1000, end: 1600 }]);
  // The signed item also rejects new reconfirmations.
  assert.throws(() => desk.transit.recordReconfirmation('ITEM-ALPHA', reconfirmLate), /frozen acceptance/);
});

test('an ineligible item cannot be signed and the signed workflow survives restart', async t => {
  const dir = await tempDir(t);
  const path = join(dir, 'desk.sqlite');
  const first = setupTransit(path);
  first.transit.uploadLoggerPacket(damagedLog1Packet());
  assert.throws(() => first.transit.issueAcceptance({
    id: 'ACC-EARLY', itemId: 'ITEM-ALPHA', signer: 'WH-1', seal: 'S', issuedAt: 1800,
  }), /cannot be signed/);
  first.transit.uploadLoggerPacket(encodedLog2());
  first.transit.uploadLoggerPacket(encodedLog3());
  const issued = first.transit.issueAcceptance(acceptanceAlpha);
  first.close();

  const reopened = new CollectionDesk(path, transitKey);
  try {
    const doc = verifyAcceptance(reopened.transit.acceptanceReceipt('ACC-ALPHA-1'), transitKey);
    assert.equal(doc.id, 'ACC-ALPHA-1');
    assert.equal(reopened.transit.decide('ITEM-ALPHA', 2150).verdict, 'accept');
    assert.deepEqual(reopened.transit.issueAcceptance(acceptanceAlpha).receipt, issued.receipt);
  } finally {
    reopened.close();
  }
});

// ---- HTTP surface ------------------------------------------------------------

test('HTTP walks registration, partial segment reports, decisions, reconfirm and signed receipt', async t => {
  const app = await httpServer(t);
  const position = await app.postJson('/positions', {
    id: 'POS-NEW', displayName: '新增仓位', maxContinuousMs: 500, receiveTimeoutMs: 9999, receiptHumidityMax: null,
  });
  assert.equal(position.status, 201);
  const batchResp = await app.postJson('/transit-batches', {
    id: 'BATCH-NEW', label: '新批次', dampStartAt: 0, dampEndAt: 100, arrivedAt: 110,
  });
  assert.equal(batchResp.status, 201);
  const itemResp = await app.postJson('/items', {
    id: 'ITEM-NEW', label: '新件', batchId: 'BATCH-NEW', positionId: 'POS-NEW', receiptHumidity: 5,
  });
  assert.equal(itemResp.status, 201);

  const upload = await app.upload(damagedLog1Packet());
  assert.equal(upload.status, 201);
  const body = await upload.json() as { report: { corruptCount: number; contradictoryCount: number } };
  assert.equal(body.report.corruptCount, 1);
  assert.equal(body.report.contradictoryCount, 1);

  const decision = await (await app.get('/items/ITEM-ALPHA/decision?at=1800')).json() as { verdict: string };
  assert.equal(decision.verdict, 'supplement');
  const evaluated = await app.postJson('/items/ITEM-ALPHA/evaluate', { at: 1800 });
  assert.equal(evaluated.status, 200);
  assert.equal((await evaluated.json()).verdict, 'supplement');

  assert.equal((await app.upload(encodedLog2())).status, 201);
  assert.equal((await app.upload(encodedLog3())).status, 201);
  const ready = await (await app.get('/items/ITEM-ALPHA/decision?at=2100')).json() as { verdict: string };
  assert.equal(ready.verdict, 'accept');

  const signed = await app.postJson('/acceptances', acceptanceAlpha);
  assert.equal(signed.status, 201);
  assert.equal(signed.headers.get('content-type'), 'application/octet-stream');
  const bytes = Buffer.from(await signed.arrayBuffer());
  assert.equal(verifyAcceptance(bytes, transitKey).id, 'ACC-ALPHA-1');
  const fetched = Buffer.from(await (await app.get('/acceptances/ACC-ALPHA-1/receipt')).arrayBuffer());
  assert.deepEqual(fetched, bytes);
  const report = await (await app.get('/logger-packets/PKT-LOG1/report')).json() as { corruptCount: number };
  assert.equal(report.corruptCount, 1);
  const card = await (await app.get('/items/ITEM-ALPHA?at=2150')).json() as {
    acceptance: { id: string } | null; decision: { verdict: string };
  };
  assert.equal(card.acceptance?.id, 'ACC-ALPHA-1');
  assert.equal(card.decision.verdict, 'accept');
  const history = await (await app.get('/items/ITEM-ALPHA/history?after=0&limit=50')).json() as Array<{ action: string }>;
  assert.ok(history.some(event => event.action === 'acceptance-issued'));

  // Retry of the same acceptance request is the same artifact with 200.
  const retry = await app.postJson('/acceptances', acceptanceAlpha);
  assert.equal(retry.status, 200);
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()), bytes);
});

test('HTTP validates the new JSON and binary routes independently', async t => {
  const app = await httpServer(t);
  for (const path of [
    '/positions?x=1', // GET list is fine; only malformed query paths below
  ]) {
    const response = await app.get(path);
    assert.equal(response.status, 200);
  }
  assert.equal((await app.postJson('/positions', { id: 3 })).status, 400);
  assert.equal((await app.postJson('/positions', {
    id: 'POS-X', displayName: 'x', maxContinuousMs: -1, receiveTimeoutMs: null, receiptHumidityMax: null,
  })).status, 400);
  assert.equal((await app.postJson('/transit-batches', {
    id: 'B', label: 'b', dampStartAt: 10, dampEndAt: 10, arrivedAt: 10,
  })).status, 400);
  assert.equal((await app.postJson('/items', { id: 'I', batchId: 'BATCH-7' })).status, 400);
  assert.equal((await app.get('/items/MISSING/decision?at=100')).status, 404);
  assert.equal((await app.get('/positions/MISSING')).status, 404);
  const badUpload = await app.upload(Buffer.from('not a logger packet at all'));
  assert.equal(badUpload.status, 400);
  assert.equal((await badUpload.json()).code, 'invalid');
  assert.equal((await app.get('/missing-transit')).status, 404);
});

// ---- offline CLI -------------------------------------------------------------

test('CLI inspect-logger, verify-acceptance and evaluate-item work on files', async t => {
  const dir = await tempDir(t);
  const loggerFile = join(dir, 'logger.bin');
  await writeFile(loggerFile, damagedLog1Packet());
  const inspect = spawnSync(process.execPath, [join(repoRoot, 'dist/src/main.js'), 'inspect-logger', loggerFile], {
    encoding: 'utf8',
  });
  assert.equal(inspect.status, 0, inspect.stderr);
  const report = JSON.parse(inspect.stdout) as { corruptCount: number; contradictoryCount: number };
  assert.equal(report.corruptCount, 1);
  assert.equal(report.contradictoryCount, 1);

  const dbPath = join(dir, 'desk.sqlite');
  const desk = setupTransit(dbPath);
  desk.transit.uploadLoggerPacket(damagedLog1Packet());
  desk.transit.uploadLoggerPacket(encodedLog2());
  desk.transit.uploadLoggerPacket(encodedLog3());
  const issued = desk.transit.issueAcceptance(acceptanceAlpha);
  const receiptFile = join(dir, 'acceptance.bin');
  await writeFile(receiptFile, issued.receipt);
  desk.close();

  const env = { ...process.env, DESK_KEY: transitKey.toString('hex'), DESK_DATABASE: dbPath };
  const verify = spawnSync(process.execPath,
    [join(repoRoot, 'dist/src/main.js'), 'verify-acceptance', receiptFile], { encoding: 'utf8', env });
  assert.equal(verify.status, 0, verify.stderr);
  const doc = JSON.parse(verify.stdout) as { id: string; positionId: string };
  assert.equal(doc.id, 'ACC-ALPHA-1');
  assert.equal(doc.positionId, 'POS-DRY');

  const tamperedFile = join(dir, 'tampered.bin');
  const tampered = Buffer.from(issued.receipt);
  tampered[tampered.length - 1]! ^= 1;
  await writeFile(tamperedFile, tampered);
  const badVerify = spawnSync(process.execPath,
    [join(repoRoot, 'dist/src/main.js'), 'verify-acceptance', tamperedFile], { encoding: 'utf8', env });
  assert.notEqual(badVerify.status, 0);
  assert.match(badVerify.stderr, /could not be verified/);

  const evaluate = spawnSync(process.execPath,
    [join(repoRoot, 'dist/src/main.js'), 'evaluate-item', 'ITEM-ALPHA', '2100'],
    { encoding: 'utf8', env });
  assert.equal(evaluate.status, 0, evaluate.stderr);
  const decision = JSON.parse(evaluate.stdout) as { verdict: string };
  assert.equal(decision.verdict, 'accept');

  // ITEM-LATE shares the now-complete evidence but its strict receive deadline has passed.
  const late = spawnSync(process.execPath,
    [join(repoRoot, 'dist/src/main.js'), 'evaluate-item', 'ITEM-LATE', '2000'],
    { encoding: 'utf8', env });
  assert.equal(late.status, 0, late.stderr);
  const lateDecision = JSON.parse(late.stdout) as { verdict: string; requiresReconfirmation: boolean };
  assert.equal(lateDecision.verdict, 'supplement');
  assert.equal(lateDecision.requiresReconfirmation, true);
});
