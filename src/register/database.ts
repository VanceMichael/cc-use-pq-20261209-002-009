import { DatabaseSync } from 'node:sqlite';
import { DeskFault } from '../protocol/format.js';

const schema = `
CREATE TABLE IF NOT EXISTS institutions (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
) STRICT;
CREATE TABLE IF NOT EXISTS instruments (
  id TEXT PRIMARY KEY,
  institution TEXT NOT NULL REFERENCES institutions(id),
  valid_from INTEGER NOT NULL,
  valid_until INTEGER NOT NULL,
  width_max INTEGER NOT NULL,
  moisture_max INTEGER NOT NULL,
  CHECK(valid_until > valid_from)
) STRICT;
CREATE TABLE IF NOT EXISTS objects (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  owner TEXT NOT NULL REFERENCES institutions(id),
  custodian TEXT NOT NULL REFERENCES institutions(id),
  created_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('expected','held','returned')),
  CHECK(due_at > created_at)
) STRICT;
CREATE TABLE IF NOT EXISTS zones (
  object_id TEXT NOT NULL REFERENCES objects(id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL CHECK(metric IN ('width','moisture')),
  tolerance INTEGER NOT NULL CHECK(tolerance >= 0),
  PRIMARY KEY(object_id,zone,metric)
) STRICT;
CREATE TABLE IF NOT EXISTS surveys (
  id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id),
  institution TEXT NOT NULL REFERENCES institutions(id),
  instrument TEXT NOT NULL REFERENCES instruments(id),
  phase TEXT NOT NULL CHECK(phase IN ('arrival','return')),
  observed_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  packet BLOB NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_arrival ON surveys(object_id) WHERE phase='arrival';
CREATE INDEX IF NOT EXISTS survey_timeline ON surveys(object_id, phase, observed_at);
CREATE TABLE IF NOT EXISTS readings (
  id TEXT NOT NULL REFERENCES surveys(id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL,
  value INTEGER NOT NULL,
  PRIMARY KEY(id,zone,metric)
) STRICT;
CREATE TABLE IF NOT EXISTS assessments (
  survey_id TEXT PRIMARY KEY REFERENCES surveys(id),
  arrival_id TEXT NOT NULL REFERENCES surveys(id),
  state TEXT NOT NULL CHECK(state IN ('clear','hold','reviewed')),
  mismatches INTEGER NOT NULL CHECK(mismatches >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS comparisons (
  survey_id TEXT NOT NULL REFERENCES assessments(survey_id),
  zone TEXT NOT NULL,
  metric TEXT NOT NULL,
  baseline INTEGER NOT NULL,
  observed INTEGER NOT NULL,
  tolerance INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  requires_review INTEGER NOT NULL CHECK(requires_review IN (0,1)),
  PRIMARY KEY(survey_id, zone, metric)
) STRICT;
CREATE TABLE IF NOT EXISTS clearances (
  survey_id TEXT PRIMARY KEY REFERENCES assessments(survey_id),
  reviewer TEXT NOT NULL,
  institution TEXT NOT NULL REFERENCES institutions(id),
  evidence TEXT NOT NULL,
  decided_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  request_sha TEXT NOT NULL,
  object_id TEXT NOT NULL UNIQUE REFERENCES objects(id),
  survey_id TEXT NOT NULL REFERENCES surveys(id),
  issued_at INTEGER NOT NULL,
  receipt BLOB NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS actions (
  sequence INTEGER PRIMARY KEY,
  object_id TEXT NOT NULL REFERENCES objects(id),
  action TEXT NOT NULL,
  reference TEXT NOT NULL,
  action_time INTEGER NOT NULL
) STRICT;`;

const transitSchema = `
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  max_continuous_ms INTEGER NOT NULL CHECK(max_continuous_ms >= 0),
  receive_timeout_ms INTEGER CHECK(receive_timeout_ms IS NULL OR receive_timeout_ms >= 0),
  receipt_humidity_max INTEGER CHECK(receipt_humidity_max IS NULL OR receipt_humidity_max >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS transit_batches (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  damp_start_at INTEGER NOT NULL,
  damp_end_at INTEGER NOT NULL,
  arrived_at INTEGER NOT NULL,
  CHECK(damp_end_at > damp_start_at)
) STRICT;
CREATE TABLE IF NOT EXISTS transit_items (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES transit_batches(id),
  position_id TEXT NOT NULL REFERENCES positions(id),
  receipt_humidity INTEGER CHECK(receipt_humidity IS NULL OR receipt_humidity >= 0),
  acceptance_id TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS logger_packets (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES transit_batches(id),
  logger_id TEXT NOT NULL,
  uploaded_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  report_json TEXT NOT NULL,
  packet BLOB NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS logger_segments (
  segment_id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL REFERENCES logger_packets(id),
  batch_id TEXT NOT NULL REFERENCES transit_batches(id),
  logger_id TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  humidity INTEGER,
  fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS segment_batch_timeline ON logger_segments(batch_id, start_at);
CREATE TABLE IF NOT EXISTS logger_segment_issues (
  sequence INTEGER PRIMARY KEY,
  packet_id TEXT NOT NULL REFERENCES logger_packets(id),
  index_no INTEGER NOT NULL,
  segment_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('corrupt','contradictory')),
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  offset INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS reconfirmations (
  item_id TEXT PRIMARY KEY REFERENCES transit_items(id),
  reviewer TEXT NOT NULL,
  evidence TEXT NOT NULL,
  decided_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS acceptances (
  id TEXT PRIMARY KEY,
  request_sha TEXT NOT NULL,
  item_id TEXT NOT NULL UNIQUE REFERENCES transit_items(id),
  issued_at INTEGER NOT NULL,
  receipt BLOB NOT NULL,
  document_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS transit_decisions (
  sequence INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES transit_items(id),
  evaluated_at INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('accept','supplement','dispose')),
  report_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS transit_actions (
  sequence INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES transit_items(id),
  action TEXT NOT NULL,
  reference TEXT NOT NULL,
  action_time INTEGER NOT NULL
) STRICT;`;

const schemaVersion = 2;

export class CollectionDatabase {
  readonly query: DatabaseSync;

  constructor(location: string) {
    this.query = new DatabaseSync(location, { enableForeignKeyConstraints: true });
    try {
      this.query.exec('PRAGMA busy_timeout=1500; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const row = this.query.prepare('PRAGMA user_version').get();
      const version = Number(row?.user_version ?? 0);
      if (version === 0) {
        this.write(() => {
          this.query.exec(schema);
          this.query.exec(transitSchema);
          this.query.exec(`PRAGMA user_version = ${schemaVersion}`);
        });
      } else if (version === 1) {
        // Additive upgrade for snapshots created before the humid-zone transit flow.
        this.write(() => {
          this.query.exec(transitSchema);
          this.query.exec(`PRAGMA user_version = ${schemaVersion}`);
        });
      } else if (version !== schemaVersion) {
        throw new DeskFault('unavailable', 'database schema version is unsupported');
      }
    } catch (error) {
      this.query.close();
      throw error;
    }
  }

  write<T>(work: () => T): T {
    this.query.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.query.exec('COMMIT');
      return result;
    } catch (error) {
      this.query.exec('ROLLBACK');
      throw error;
    }
  }

  read<T>(work: () => T): T {
    this.query.exec('BEGIN');
    try {
      const result = work();
      this.query.exec('COMMIT');
      return result;
    } catch (error) {
      this.query.exec('ROLLBACK');
      throw error;
    }
  }

  log(objectId: string, action: string, reference: string, time: number): void {
    this.query.prepare('INSERT INTO actions(object_id,action,reference,action_time) VALUES(?,?,?,?)')
      .run(objectId, action, reference, time);
  }

  close(): void {
    this.query.close();
  }
}
