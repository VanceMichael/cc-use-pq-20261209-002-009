import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DeskFault, MAX_PACKET, type FaultCode } from '../protocol/format.js';
import { LOGGER_MAX_PACKET } from '../protocol/logger.js';
import { CollectionDesk } from './desk.js';
import { body, clearance, handoff, institution, instrument, jsonBody, loan,
  numericParameter, registerFilter, acceptanceRequest, evaluationTime, optionalQueryTime,
  positionRule, reconfirmation, transitBatch, transitItem } from './http-input.js';

const failureStatus: Record<FaultCode, number> = {
  invalid: 400,
  'too-large': 413,
  missing: 404,
  conflict: 409,
  forbidden: 403,
  unavailable: 503,
};

function send(res: ServerResponse, status: number, payload: unknown): void {
  const binary = Buffer.isBuffer(payload);
  const bytes = binary ? payload : Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': binary ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
  });
  res.end(bytes);
}

function pathId(path: string, expression: RegExp): string | undefined {
  const match = expression.exec(path);
  if (!match) {
    return undefined;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    throw new DeskFault('invalid', 'malformed identifier encoding');
  }
}

async function route(desk: CollectionDesk, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const rawUrl = req.url;
  if (!rawUrl || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')) {
    throw new DeskFault('invalid', 'request target must be a relative path');
  }
  const url = new URL(rawUrl, 'http://localhost');
  const path = url.pathname;
  if (req.method === 'GET') {
    if (path === '/health') {
      return send(res, 200, { up: true });
    }
    if (path === '/loans') {
      return send(res, 200, desk.register(registerFilter(url.searchParams)));
    }
    const loanId = pathId(path, /^\/loans\/([^/]+)$/);
    if (loanId) {
      return send(res, 200, desk.lookup(loanId));
    }
    const history = pathId(path, /^\/loans\/([^/]+)\/history$/);
    if (history) {
      const after = numericParameter(url.searchParams, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = numericParameter(url.searchParams, 'limit', 50, 1, 200);
      return send(res, 200, desk.history(history, after, limit));
    }
    const surveyId = pathId(path, /^\/surveys\/([^/]+)\/packet$/);
    if (surveyId) {
      return send(res, 200, desk.intake.packet(surveyId));
    }
    const handoffId = pathId(path, /^\/handoffs\/([^/]+)\/receipt$/);
    if (handoffId) {
      return send(res, 200, desk.custody.receipt(handoffId));
    }

    if (path === '/positions') {
      return send(res, 200, desk.transit.listPositions());
    }
    const positionId = pathId(path, /^\/positions\/([^/]+)$/);
    if (positionId) {
      return send(res, 200, desk.transit.getPosition(positionId));
    }
    if (path === '/transit-batches') {
      return send(res, 200, desk.transit.listBatches());
    }
    const batchId = pathId(path, /^\/transit-batches\/([^/]+)$/);
    if (batchId) {
      return send(res, 200, desk.transit.getBatch(batchId));
    }
    if (path === '/items') {
      const at = optionalQueryTime(url.searchParams, 'at');
      return send(res, 200, at === undefined ? desk.transit.listItems()
        : desk.transit.listItemsWithDecisions(at));
    }
    const itemDecision = pathId(path, /^\/items\/([^/]+)\/decision$/);
    if (itemDecision) {
      const at = optionalQueryTime(url.searchParams, 'at') ?? Date.now();
      return send(res, 200, desk.transit.decide(itemDecision, at));
    }
    const itemHistory = pathId(path, /^\/items\/([^/]+)\/history$/);
    if (itemHistory) {
      const after = numericParameter(url.searchParams, 'after', 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = numericParameter(url.searchParams, 'limit', 50, 1, 200);
      return send(res, 200, desk.transit.history(itemHistory, after, limit));
    }
    const itemId = pathId(path, /^\/items\/([^/]+)$/);
    if (itemId) {
      return send(res, 200, desk.transit.itemView(itemId, optionalQueryTime(url.searchParams, 'at')));
    }
    const loggerReport = pathId(path, /^\/logger-packets\/([^/]+)\/report$/);
    if (loggerReport) {
      return send(res, 200, desk.transit.loggerPacketReport(loggerReport));
    }
    const loggerPacket = pathId(path, /^\/logger-packets\/([^/]+)\/packet$/);
    if (loggerPacket) {
      return send(res, 200, desk.transit.loggerPacketBytes(loggerPacket));
    }
    const acceptanceReceipt = pathId(path, /^\/acceptances\/([^/]+)\/receipt$/);
    if (acceptanceReceipt) {
      return send(res, 200, desk.transit.acceptanceReceipt(acceptanceReceipt));
    }
    const acceptanceId = pathId(path, /^\/acceptances\/([^/]+)$/);
    if (acceptanceId) {
      return send(res, 200, desk.transit.acceptanceDocument(acceptanceId));
    }
  }
  if (req.method === 'POST') {
    if (path === '/institutions') {
      const input = institution(await jsonBody(req));
      desk.catalogue.registerInstitution(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/instruments') {
      const input = instrument(await jsonBody(req));
      desk.catalogue.registerInstrument(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/loans') {
      const input = loan(await jsonBody(req));
      desk.catalogue.addLoan(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/surveys') {
      const input = await body(req, MAX_PACKET, 'application/octet-stream');
      const result = desk.intake.accept(input);
      return send(res, result.repeated ? 200 : 201, result);
    }
    const reviewId = pathId(path, /^\/surveys\/([^/]+)\/clearance$/);
    if (reviewId) {
      const input = clearance(await jsonBody(req));
      return send(res, 200, desk.conservation.recordClearance(reviewId, input));
    }
    if (path === '/handoffs') {
      const request = handoff(await jsonBody(req));
      const issued = desk.custody.issue(request);
      return send(res, issued.repeated ? 200 : 201, issued.receipt);
    }

    if (path === '/positions') {
      const input = positionRule(await jsonBody(req));
      desk.transit.registerPosition(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/transit-batches') {
      const input = transitBatch(await jsonBody(req));
      desk.transit.registerBatch(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/items') {
      const input = transitItem(await jsonBody(req));
      desk.transit.registerItem(input);
      return send(res, 201, { id: input.id });
    }
    if (path === '/logger-packets') {
      const bytes = await body(req, LOGGER_MAX_PACKET, 'application/octet-stream');
      const result = desk.transit.uploadLoggerPacket(bytes);
      return send(res, result.repeated ? 200 : 201, result);
    }
    const itemEvaluate = pathId(path, /^\/items\/([^/]+)\/evaluate$/);
    if (itemEvaluate) {
      const at = evaluationTime(await jsonBody(req));
      return send(res, 200, desk.transit.review(itemEvaluate, at));
    }
    const itemReconfirm = pathId(path, /^\/items\/([^/]+)\/reconfirm$/);
    if (itemReconfirm) {
      const input = reconfirmation(await jsonBody(req));
      return send(res, 200, desk.transit.recordReconfirmation(itemReconfirm, input));
    }
    if (path === '/acceptances') {
      const request = acceptanceRequest(await jsonBody(req));
      const issued = desk.transit.issueAcceptance(request);
      return send(res, issued.repeated ? 200 : 201, issued.receipt);
    }
  }
  throw new DeskFault('missing', 'route not found');
}

export function createDeskServer(desk: CollectionDesk) {
  const server = createServer({ requestTimeout: 10_000, keepAliveTimeout: 2_000 },
    (req, res) => {
      void route(desk, req, res).catch((error: unknown) => {
        if (res.destroyed || res.headersSent) {
          res.destroy();
          return;
        }
        if (!req.complete || !req.readableEnded) {
          res.setHeader('connection', 'close');
          res.once('finish', () => req.destroy());
        }
        if (error instanceof DeskFault) {
          send(res, failureStatus[error.code], { error: error.message, code: error.code, offset: error.offset });
        } else {
          const databaseBusy = error instanceof Error && 'errcode' in error && error.errcode === 5;
          send(res, databaseBusy ? 503 : 500, { error: databaseBusy ? 'register is busy' : 'internal error' });
        }
      });
    });
  server.headersTimeout = 5_000;
  return server;
}
