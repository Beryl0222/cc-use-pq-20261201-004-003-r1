import type { DatabaseSync } from "node:sqlite";

const schema = `
CREATE TABLE taxonomies (
  id TEXT PRIMARY KEY,
  document TEXT NOT NULL
) STRICT;
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  family TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('desk', 'tour', 'inbox')),
  batch TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK (latest > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1)),
  FOREIGN KEY (id, latest) REFERENCES revisions(item, number) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TABLE revisions (
  item TEXT NOT NULL REFERENCES questions(id),
  number INTEGER NOT NULL CHECK (number > 0),
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  actor TEXT NOT NULL,
  text TEXT NOT NULL,
  note TEXT NOT NULL,
  parent INTEGER,
  carry INTEGER NOT NULL CHECK (carry IN (0, 1)),
  PRIMARY KEY (item, number),
  FOREIGN KEY (item, parent) REFERENCES revisions(item, number)
) STRICT;
CREATE INDEX revisions_by_taxonomy ON revisions(taxonomy, item, number);
CREATE TABLE votes (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  seat INTEGER NOT NULL CHECK (seat IN (1, 2)),
  actor TEXT NOT NULL,
  annotation TEXT NOT NULL,
  PRIMARY KEY (item, revision, seat),
  UNIQUE (item, revision, actor),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE decisions (
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  document TEXT NOT NULL,
  PRIMARY KEY (item, revision),
  FOREIGN KEY (item, revision) REFERENCES revisions(item, number)
) STRICT;
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  taxonomy TEXT NOT NULL REFERENCES taxonomies(id),
  fingerprint TEXT NOT NULL,
  manifest TEXT NOT NULL,
  actor TEXT NOT NULL,
  issued_at TEXT NOT NULL
) STRICT;
CREATE INDEX releases_by_taxonomy ON releases(taxonomy, id);
CREATE TABLE release_rows (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_rows_by_item ON release_rows(item, release);
CREATE TABLE release_members (
  release TEXT NOT NULL REFERENCES releases(id),
  item TEXT NOT NULL,
  revision INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  partition TEXT CHECK (partition IN ('train','holdout')),
  status TEXT NOT NULL CHECK (status IN ('exported','represented','excluded')),
  represented_by TEXT,
  PRIMARY KEY (release, item),
  FOREIGN KEY (item, revision) REFERENCES decisions(item, revision)
) STRICT;
CREATE INDEX release_members_by_item ON release_members(item, release);
CREATE TABLE withdrawals (
  item TEXT PRIMARY KEY REFERENCES questions(id),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE requests (
  actor TEXT NOT NULL,
  request_key TEXT NOT NULL,
  digest TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (actor, request_key)
) STRICT;
`;

// 去标识交付子系统：合作方、线索标记、披露稿与复核、同源链接、
// 合作方批次交付、逐行留存、停止领取、馆务事件和累计暴露账本。
const deidSchema = `
CREATE TABLE IF NOT EXISTS partners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','suspended')),
  suspension_reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS clues (
  id TEXT PRIMARY KEY,
  item TEXT NOT NULL REFERENCES questions(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  kind TEXT NOT NULL CHECK (kind IN ('name','contact','quasi')),
  referent TEXT NOT NULL CHECK (referent IN ('visitor','relayed_visitor','venue','exhibit','organization')),
  cluster TEXT NOT NULL DEFAULT '',
  weight INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 5),
  facets TEXT NOT NULL,
  start INTEGER NOT NULL CHECK (start >= 0),
  end INTEGER NOT NULL CHECK (end > start),
  quote TEXT NOT NULL,
  note TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','retracted'))
) STRICT;
CREATE INDEX IF NOT EXISTS clues_by_item ON clues(item, revision, id);
CREATE TABLE IF NOT EXISTS disclosures (
  id TEXT PRIMARY KEY,
  item TEXT NOT NULL REFERENCES questions(id),
  source_revision INTEGER NOT NULL CHECK (source_revision > 0),
  text TEXT NOT NULL,
  note TEXT NOT NULL,
  draft_actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected')),
  version INTEGER NOT NULL CHECK (version > 0),
  masks TEXT NOT NULL,
  review TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS disclosures_by_item ON disclosures(item, id);
CREATE TABLE IF NOT EXISTS source_links (
  left_item TEXT NOT NULL REFERENCES questions(id),
  right_item TEXT NOT NULL REFERENCES questions(id),
  reason TEXT NOT NULL,
  note TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (left_item, right_item)
) STRICT;
CREATE TABLE IF NOT EXISTS partner_deliveries (
  id TEXT PRIMARY KEY,
  partner TEXT NOT NULL REFERENCES partners(id),
  plan_fingerprint TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('issued','withheld')),
  reason TEXT NOT NULL DEFAULT '',
  incident TEXT,
  manifest TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS deliveries_by_partner ON partner_deliveries(partner, id);
CREATE TABLE IF NOT EXISTS delivery_rows (
  delivery TEXT NOT NULL REFERENCES partner_deliveries(id),
  row_key TEXT NOT NULL,
  item TEXT NOT NULL REFERENCES questions(id),
  disclosure TEXT NOT NULL REFERENCES disclosures(id),
  partition TEXT NOT NULL CHECK (partition IN ('train','holdout')),
  document TEXT NOT NULL,
  PRIMARY KEY (delivery, row_key)
) STRICT;
CREATE INDEX IF NOT EXISTS delivery_rows_by_item ON delivery_rows(item);
CREATE INDEX IF NOT EXISTS delivery_rows_by_disclosure ON delivery_rows(disclosure);
CREATE TABLE IF NOT EXISTS delivery_holds (
  id TEXT PRIMARY KEY,
  delivery TEXT NOT NULL REFERENCES partner_deliveries(id),
  row_key TEXT,
  incident TEXT,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS holds_by_delivery ON delivery_holds(delivery);
CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('missed_redaction','shared_source','cumulative_exposure','other')),
  status TEXT NOT NULL CHECK (status IN ('open','diagnosed','remediated','closed')),
  target TEXT NOT NULL,
  note TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  diagnosis TEXT,
  resolution TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS partner_exposure_ledger (
  partner TEXT NOT NULL REFERENCES partners(id),
  delivery TEXT NOT NULL,
  row_key TEXT NOT NULL,
  item TEXT NOT NULL,
  disclosure TEXT NOT NULL,
  clue TEXT NOT NULL,
  cluster TEXT NOT NULL,
  facet TEXT NOT NULL,
  weight INTEGER NOT NULL,
  literal TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS exposure_by_partner_cluster ON partner_exposure_ledger(partner, cluster);
CREATE INDEX IF NOT EXISTS exposure_by_partner ON partner_exposure_ledger(partner);
`;

export function initialize(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version);
  const initial = version();
  if (initial === 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = version();
      if (current === 0) {
        db.exec(schema);
        db.exec(deidSchema);
        db.exec("PRAGMA user_version = 2");
      } else if (current !== 2) {
        throw new Error(`不支持的语料数据库版本 ${current}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial === 1) {
    // 任务 01/02 的库：追加去标识子系统表并升级版本。
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(deidSchema);
      db.exec("PRAGMA user_version = 2");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } else if (initial !== 2) {
    throw new Error(`不支持的语料数据库版本 ${initial}`);
  }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
}
