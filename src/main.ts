import { readOfflinePacket, explainReceipt } from './desk/inspection.js';
import { CollectionDesk } from './desk/desk.js';
import { createDeskServer } from './desk/server.js';
import { verifyReceipt } from './custody/receipt.js';
import { decodeSurvey } from './protocol/survey.js';
import { parseLoggerBatch, LOGGER_MAX_PACKET } from './protocol/logger.js';
import { verifyAcceptance } from './transit/acceptance.js';
import { TransitOffice } from './transit/office.js';
import { CollectionDatabase } from './register/database.js';
import { MAX_PACKET, integer } from './protocol/format.js';

function loadKey(): Buffer {
  const hex = process.env.DESK_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('DESK_KEY must contain 32 bytes in hexadecimal');
  }
  return Buffer.from(hex, 'hex');
}

/** Read-only evaluation does not sign, so a missing key simply yields a dummy buffer. */
function loadOptionalKey(): Buffer {
  const hex = process.env.DESK_KEY ?? '';
  return /^[0-9a-fA-F]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : Buffer.alloc(32);
}

async function run(args: string[]): Promise<void> {
  switch (args[0] ?? 'serve') {
    case 'serve': {
      if (args.length > 1) {
        throw new Error('Usage: npm start -- serve');
      }
      const path = process.env.DESK_DATABASE ?? 'collection.sqlite';
      const port = integer(Number(process.env.DESK_PORT ?? '8080'), 'port', 0, 65_535);
      const desk = new CollectionDesk(path, loadKey());
      const server = createDeskServer(desk);
      server.once('error', error => {
        desk.close();
        console.error(error.message);
        process.exitCode = 1;
      });
      const stop = () => server.close(() => desk.close());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address !== 'string') {
          console.log(`Collection desk listening on http://127.0.0.1:${address.port}`);
        }
      });
      return;
    }
    case 'verify': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- verify RECEIPT');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1]!, MAX_PACKET + 32), loadKey());
      console.log(JSON.stringify(receipt, null, 2));
      return;
    }
    case 'inspect-survey': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-survey SURVEY');
      }
      const survey = decodeSurvey(await readOfflinePacket(args[1]!, MAX_PACKET));
      console.log(JSON.stringify(survey, null, 2));
      return;
    }
    case 'check-pair': {
      if (args.length !== 4) {
        throw new Error('Usage: npm start -- check-pair RECEIPT ARRIVAL RETURN');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1]!, MAX_PACKET + 32), loadKey());
      const arrival = decodeSurvey(await readOfflinePacket(args[2]!, MAX_PACKET));
      const returned = decodeSurvey(await readOfflinePacket(args[3]!, MAX_PACKET));
      const result = explainReceipt(receipt, arrival, returned);
      console.log(JSON.stringify(result, null, 2));
      if (!result.consistent) {
        process.exitCode = 2;
      }
      return;
    }
    case 'inspect-logger': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-logger LOGGER_PACKET');
      }
      const report = parseLoggerBatch(await readOfflinePacket(args[1]!, LOGGER_MAX_PACKET));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case 'verify-acceptance': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- verify-acceptance ACCEPTANCE_RECEIPT');
      }
      const document = verifyAcceptance(
        await readOfflinePacket(args[1]!, MAX_PACKET + 32), loadKey(),
      );
      console.log(JSON.stringify(document, null, 2));
      return;
    }
    case 'evaluate-item': {
      if (args.length !== 3) {
        throw new Error('Usage: npm start -- evaluate-item ITEM_ID EVALUATED_AT');
      }
      const itemId = args[1]!;
      const evaluatedAt = integer(Number(args[2]), 'evaluation time', 0, 8_640_000_000_000_000);
      const database = new CollectionDatabase(process.env.DESK_DATABASE ?? 'collection.sqlite');
      try {
        const office = new TransitOffice(database, loadOptionalKey());
        console.log(JSON.stringify(office.decide(itemId, evaluatedAt), null, 2));
      } finally {
        database.close();
      }
      return;
    }
    default:
      throw new Error('Usage: npm start -- serve | verify RECEIPT | inspect-survey SURVEY | '
        + 'check-pair RECEIPT ARRIVAL RETURN | inspect-logger LOGGER_PACKET | '
        + 'verify-acceptance ACCEPTANCE_RECEIPT | evaluate-item ITEM_ID AT');
  }
}

void run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
