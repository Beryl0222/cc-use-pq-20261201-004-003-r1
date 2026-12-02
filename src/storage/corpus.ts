import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { conflict } from "../errors.js";
import type { Question, Revision } from "../editing/question.js";
import type { Decision, Vote } from "../editing/review.js";
import type { Taxonomy } from "../editing/taxonomy.js";
import type { Candidate } from "../publication/groups.js";
import type { MemberUse } from "../publication/lineage.js";
import type { CorpusRow, Manifest, Plan } from "../publication/plan.js";
import type { Partition } from "../publication/split.js";
import { initialize } from "./schema.js";
import type {
  Clue, DeliveryHold, DeliveryRowRecord, Disclosure, IncidentRecord,
  LedgerEntry, Partner, PartnerDeliveryRecord, SourceLink,
} from "../deid/model.js";

interface QuestionRow {
  id: string;
  family: string;
  channel: Question["channel"];
  batch: string;
  author: string;
  latest: number;
  version: number;
  withdrawn: number;
}

interface RevisionRow {
  item: string;
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
}

export interface Withdrawal {
  item: string;
  actor: string;
  reason: string;
  at: string;
}

interface ReleaseSummary {
  id: string;
  taxonomy: string;
  fingerprint: string;
  actor: string;
  issuedAt: string;
  withdrawnMembers: number;
}

export interface Issuance extends MemberUse {
  release: string;
  group: string;
  partition: Partition | null;
  issuedAt: string;
}
 
export interface Release extends ReleaseSummary {
  manifest: Manifest;
}

interface CandidateRow extends QuestionRow {
  number: number;
  taxonomy: string;
  actor: string;
  text: string;
  note: string;
  parent: number | null;
  carry: number;
  decision: string | null;
}

interface QueueOptions {
  after: string;
  limit: number;
  taxonomy?: string;
}

interface QueueRow extends CandidateRow {
  voteCount: number;
  ownVote: number;
}

function decode<T>(text: string): T {
  return JSON.parse(text) as T;
}

function questionOf(row: QuestionRow): Question {
  return {
    id: row.id,
    author: row.author,
    family: row.family,
    channel: row.channel,
    batch: row.batch,
    latest: row.latest,
    version: row.version,
    withdrawn: Boolean(row.withdrawn),
  };
}

function revisionOf(row: RevisionRow): Revision {
  return {
    itemId: row.item,
    number: row.number,
    taxonomy: row.taxonomy,
    actor: row.actor,
    text: row.text,
    note: row.note,
    parent: row.parent,
    carry: Boolean(row.carry),
  };
}

function candidateOf(row: CandidateRow): Candidate {
  return {
    question: questionOf(row),
    revision: revisionOf({ ...row, item: row.id }),
    decision: row.decision === null ? undefined : decode<Decision>(row.decision),
  };
}

const selectCandidate = `
  SELECT q.*, r.number, r.taxonomy, r.actor, r.text, r.note, r.parent, r.carry, d.document AS decision
  FROM questions q
  JOIN revisions r ON r.item = q.id AND r.number = q.latest
  LEFT JOIN decisions d ON d.item = r.item AND d.revision = r.number
`;

const releaseSummary = `
  rel.id, rel.taxonomy, rel.fingerprint, rel.actor, rel.issued_at AS issuedAt,
  (SELECT count(*) FROM release_rows rr JOIN withdrawals w ON w.item = rr.item
   WHERE rr.release = rel.id) AS withdrawnMembers
`;

export class Corpus {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    try {
      initialize(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private statement(sql: string): StatementSync {
    const existing = this.statements.get(sql);
    if (existing) {
      return existing;
    }
    const prepared = this.db.prepare(sql);
    this.statements.set(sql, prepared);
    return prepared;
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.statement(sql).get(...values) as T | undefined;
  }

  private all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.statement(sql).all(...values) as T[];
  }

  private run(sql: string, ...values: SQLInputValue[]): void {
    this.statement(sql).run(...values);
  }

  transaction<T>(write: boolean, work: () => T): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  request<T>(actor: string, key: string, digest: string, work: () => T): { data: T; replayed: boolean } {
    return this.transaction(true, () => {
      const previous = this.one<{ digest: string; response: string }>(
        "SELECT digest, response FROM requests WHERE actor = ? AND request_key = ?", actor, key,
      );
      if (previous) {
        if (digest !== previous.digest) {
          conflict("request_reused", "该操作编号已用于不同的请求内容");
        }
        return { data: decode<T>(previous.response), replayed: true };
      }
      const data = work();
      this.run("INSERT INTO requests VALUES (?, ?, ?, ?)", actor, key, digest, JSON.stringify(data));
      return { data, replayed: false };
    });
  }

  addTaxonomy(taxonomy: Taxonomy): void {
    this.run("INSERT INTO taxonomies VALUES (?, ?)", taxonomy.id, JSON.stringify(taxonomy));
  }

  taxonomy(id: string): Taxonomy | undefined {
    const row = this.one<{ document: string }>("SELECT document FROM taxonomies WHERE id = ?", id);
    return row && decode<Taxonomy>(row.document);
  }

  taxonomies(after: string, limit: number): Taxonomy[] {
    return this.all<{ document: string }>(
      "SELECT document FROM taxonomies WHERE id > ? ORDER BY id LIMIT ?", after, limit,
    ).map((row) => decode<Taxonomy>(row.document));
  }

  addQuestion(question: Question, revision: Revision): void {
    this.run(
      "INSERT INTO questions (id, author, family, channel, batch, latest, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
      question.id, question.author, question.family, question.channel, question.batch, question.latest, question.version,
    );
    this.addRevision(revision);
  }

  question(id: string): Question | undefined {
    const row = this.one<QuestionRow>("SELECT * FROM questions WHERE id = ?", id);
    return row && questionOf(row);
  }

  addRevision(revision: Revision): void {
    this.run(
      "INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      revision.itemId, revision.number, revision.taxonomy, revision.actor, revision.text,
      revision.note, revision.parent, Number(revision.carry),
    );
    if (revision.parent !== null) {
      this.run("UPDATE questions SET latest = ?, version = version + 1 WHERE id = ?", revision.number, revision.itemId);
    }
  }

  revision(item: string, number: number): Revision | undefined {
    const row = this.one<RevisionRow>("SELECT * FROM revisions WHERE item = ? AND number = ?", item, number);
    return row && revisionOf(row);
  }

  revisions(item: string, after: number, limit: number): Revision[] {
    return this.all<RevisionRow>(
      "SELECT * FROM revisions WHERE item = ? AND number > ? ORDER BY number LIMIT ?", item, after, limit,
    ).map(revisionOf);
  }

  votes(item: string, revision: number): Vote[] {
    return this.all<{ actor: string; annotation: string }>(
      "SELECT actor, annotation FROM votes WHERE item = ? AND revision = ? ORDER BY seat", item, revision,
    ).map((record) => ({ actor: record.actor, annotation: decode<Vote["annotation"]>(record.annotation) }));
  }

  addVote(item: string, revision: number, seat: number, vote: Vote): void {
    this.run("INSERT INTO votes VALUES (?, ?, ?, ?, ?)", item, revision, seat, vote.actor, JSON.stringify(vote.annotation));
    this.touch(item);
  }

  decision(item: string, revision: number): Decision | undefined {
    const row = this.one<{ document: string }>(
      "SELECT document FROM decisions WHERE item = ? AND revision = ?", item, revision,
    );
    return row && decode<Decision>(row.document);
  }

  addDecision(item: string, revision: number, decision: Decision): void {
    this.run("INSERT INTO decisions VALUES (?, ?, ?)", item, revision, JSON.stringify(decision));
  }

  touch(item: string): void {
    this.run("UPDATE questions SET version = version + 1 WHERE id = ?", item);
  }

  withdraw(item: string, actor: string, reason: string, at: string): void {
    this.run("INSERT INTO withdrawals VALUES (?, ?, ?, ?)", item, actor, reason, at);
    this.run("UPDATE questions SET withdrawn = 1, version = version + 1 WHERE id = ?", item);
  }

  withdrawal(item: string): Withdrawal | undefined {
    return this.one<Withdrawal>("SELECT * FROM withdrawals WHERE item = ?", item);
  }

  candidates(taxonomy: string, limit: number): Candidate[] {
    return this.all<CandidateRow>(
      selectCandidate + " WHERE r.taxonomy = ? AND q.withdrawn = 0 ORDER BY q.id LIMIT ?", taxonomy, limit,
    ).map(candidateOf);
  }

  queue(role: "reviewer" | "adjudicator", actor: string, options: QueueOptions) {
    const counts = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest)`;
    const self = `(SELECT COUNT(*) FROM votes v WHERE v.item = q.id AND v.revision = q.latest AND v.actor = ?)`;
    const select = selectCandidate.replace("d.document AS decision", `d.document AS decision, ${counts} AS voteCount, ${self} AS ownVote`);
    const seatCondition = role === "reviewer" ? "voteCount < 2" : "voteCount = 2";
    const rows = this.all<QueueRow>(`
      SELECT * FROM (${select}
        WHERE q.id > ? AND q.withdrawn = 0 AND d.document IS NULL
          AND q.author <> ? AND r.actor <> ? AND (? IS NULL OR r.taxonomy = ?)
      ) AS eligible
      WHERE ownVote = 0 AND ${seatCondition}
      ORDER BY id LIMIT ?
    `, actor, options.after, actor, actor, options.taxonomy ?? null, options.taxonomy ?? null, options.limit);
    return rows.map((row) => ({ ...candidateOf(row), voteCount: row.voteCount }));
  }

  addRelease(id: string, actor: string, date: string, plan: Plan): void {
    this.run(
      "INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?)",
      id, plan.manifest.taxonomy.id, plan.fingerprint, JSON.stringify(plan.manifest), actor, date,
    );
    for (const group of plan.manifest.groups) {
      for (const use of group.uses) {
        this.run("INSERT INTO release_members VALUES (?, ?, ?, ?, ?, ?, ?)",
          id, use.itemId, use.revision, group.id, group.partition, use.status, use.representedBy);
      }
    }
    for (const row of plan.rows) {
      this.run(
        "INSERT INTO release_rows VALUES (?, ?, ?, ?, ?)",
        id, row.itemId, row.revision, row.partition, JSON.stringify(row),
      );
    }
  }

  release(id: string): Release | undefined {
    const row = this.one<ReleaseSummary & { manifest: string }>(
      `SELECT ${releaseSummary}, rel.manifest FROM releases rel WHERE rel.id = ?`, id,
    );
    return row && { ...row, manifest: decode<Manifest>(row.manifest) };
  }

  releases(after: string, limit: number, taxonomy?: string): ReleaseSummary[] {
    return this.all<ReleaseSummary>(
      `SELECT ${releaseSummary} FROM releases rel WHERE rel.id > ? AND (? IS NULL OR rel.taxonomy = ?)
      ORDER BY rel.id LIMIT ?`, after, taxonomy ?? null, taxonomy ?? null, limit,
    );
  }

  issuances(itemId: string, after: string, limit: number): Issuance[] {
    return this.all<Issuance>(`
      SELECT m.item AS itemId, m.revision, m.release, m.group_id AS "group", m.partition,
        m.status, m.represented_by AS representedBy, rel.issued_at AS issuedAt
      FROM release_members m JOIN releases rel ON rel.id = m.release
      WHERE m.item = ? AND m.release > ? ORDER BY m.release LIMIT ?
    `, itemId, after, limit);
  }

  releaseRows(id: string, partition: Partition): CorpusRow[] {
    return this.all<{ document: string }>(
      "SELECT document FROM release_rows WHERE release = ? AND partition = ? ORDER BY item",
      id, partition,
    ).map((row) => decode<CorpusRow>(row.document));
  }

  // ---- 去标识交付子系统 ----

  addPartner(partner: Partner): void {
    this.run(
      "INSERT INTO partners (id, name, note, status, suspension_reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      partner.id, partner.name, partner.note, partner.status, partner.suspensionReason,
      partner.actor, partner.createdAt,
    );
  }

  partner(id: string): Partner | undefined {
    const row = this.one<{
      id: string; name: string; note: string; status: Partner["status"];
      suspension_reason: string; actor: string; created_at: string;
    }>("SELECT * FROM partners WHERE id = ?", id);
    return row && {
      id: row.id, name: row.name, note: row.note, status: row.status,
      suspensionReason: row.suspension_reason, actor: row.actor, createdAt: row.created_at,
    };
  }

  partners(after: string, limit: number): Partner[] {
    return this.all<{
      id: string; name: string; note: string; status: Partner["status"];
      suspension_reason: string; actor: string; created_at: string;
    }>("SELECT * FROM partners WHERE id > ? ORDER BY id LIMIT ?", after, limit)
      .map((row) => ({
        id: row.id, name: row.name, note: row.note, status: row.status,
        suspensionReason: row.suspension_reason, actor: row.actor, createdAt: row.created_at,
      }));
  }

  setPartnerStatus(id: string, status: Partner["status"], reason: string): void {
    this.run("UPDATE partners SET status = ?, suspension_reason = ? WHERE id = ?", status, reason, id);
  }

  addClue(clue: Clue): void {
    this.run(
      `INSERT INTO clues (id, item, revision, kind, referent, cluster, weight, facets,
        start, end, quote, note, actor, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      clue.id, clue.itemId, clue.revision, clue.kind, clue.referent, clue.cluster,
      clue.weight, JSON.stringify(clue.facets), clue.start, clue.end, clue.quote, clue.note,
      clue.actor, clue.createdAt, clue.status,
    );
  }

  clue(id: string): Clue | undefined {
    const row = this.one<ClueRow>("SELECT * FROM clues WHERE id = ?", id);
    return row && clueOf(row);
  }

  cluesForItem(itemId: string, revision?: number): Clue[] {
    const rows = revision === undefined
      ? this.all<ClueRow>("SELECT * FROM clues WHERE item = ? ORDER BY id", itemId)
      : this.all<ClueRow>("SELECT * FROM clues WHERE item = ? AND revision = ? ORDER BY id", itemId, revision);
    return rows.map(clueOf);
  }

  retractClue(id: string): void {
    this.run("UPDATE clues SET status = 'retracted' WHERE id = ?", id);
  }

  addDisclosure(disclosure: Disclosure): void {
    this.run(
      `INSERT INTO disclosures (id, item, source_revision, text, note, draft_actor, created_at,
        status, version, masks, review)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      disclosure.id, disclosure.itemId, disclosure.sourceRevision, disclosure.text, disclosure.note,
      disclosure.draftActor, disclosure.createdAt, disclosure.status, disclosure.version,
      JSON.stringify(disclosure.masks), disclosure.confirmation ? JSON.stringify(disclosure.confirmation) : null,
    );
  }

  disclosure(id: string): Disclosure | undefined {
    const row = this.one<DisclosureRow>("SELECT * FROM disclosures WHERE id = ?", id);
    return row && disclosureOf(row);
  }

  disclosuresForItem(itemId: string): Disclosure[] {
    return this.all<DisclosureRow>("SELECT * FROM disclosures WHERE item = ? ORDER BY id", itemId).map(disclosureOf);
  }

  saveDisclosureReview(id: string, status: Disclosure["status"], review: Disclosure["confirmation"]): void {
    this.run("UPDATE disclosures SET status = ?, review = ? WHERE id = ?",
      status, JSON.stringify(review), id);
  }

  addSourceLink(link: SourceLink): void {
    this.run(
      "INSERT INTO source_links (left_item, right_item, reason, note, actor, at) VALUES (?, ?, ?, ?, ?, ?)",
      link.left, link.right, link.reason, link.note, link.actor, link.at,
    );
  }

  sourceLinks(): SourceLink[] {
    return this.all<{
      left_item: string; right_item: string; reason: string; note: string; actor: string; at: string;
    }>("SELECT * FROM source_links ORDER BY left_item, right_item")
      .map((row) => ({
        left: row.left_item, right: row.right_item, reason: row.reason,
        note: row.note, actor: row.actor, at: row.at,
      }));
  }

  addDelivery(delivery: PartnerDeliveryRecord, rows: DeliveryRowRecord[], ledger: LedgerEntry[]): void {
    this.run(
      `INSERT INTO partner_deliveries (id, partner, plan_fingerprint, actor, created_at, status, reason, incident, manifest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      delivery.id, delivery.partner, delivery.planFingerprint, delivery.actor, delivery.createdAt,
      delivery.status, delivery.reason, delivery.incidentId, JSON.stringify(delivery.manifest),
    );
    for (const row of rows) {
      this.run(
        "INSERT INTO delivery_rows (delivery, row_key, item, disclosure, partition, document) VALUES (?, ?, ?, ?, ?, ?)",
        row.delivery, row.rowKey, row.item, row.disclosure, row.partition, JSON.stringify(row.document),
      );
    }
    for (const entry of ledger) {
      this.run(
        `INSERT INTO partner_exposure_ledger
          (partner, delivery, row_key, item, disclosure, clue, cluster, facet, weight, literal, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        entry.partner, entry.delivery, entry.rowKey, entry.item, entry.disclosure, entry.clue,
        entry.cluster, entry.facet, entry.weight, entry.literal, entry.at,
      );
    }
  }

  delivery(id: string): PartnerDeliveryRecord | undefined {
    const row = this.one<{
      id: string; partner: string; plan_fingerprint: string; actor: string; created_at: string;
      status: PartnerDeliveryRecord["status"]; reason: string; incident: string | null; manifest: string;
    }>("SELECT * FROM partner_deliveries WHERE id = ?", id);
    return row && {
      id: row.id, partner: row.partner, planFingerprint: row.plan_fingerprint, actor: row.actor,
      createdAt: row.created_at, status: row.status, reason: row.reason, incidentId: row.incident,
      manifest: decode<PartnerDeliveryRecord["manifest"]>(row.manifest),
    };
  }

  deliveriesForPartner(partner: string, after: string, limit: number): PartnerDeliveryRecord[] {
    return this.all<{
      id: string; partner: string; plan_fingerprint: string; actor: string; created_at: string;
      status: PartnerDeliveryRecord["status"]; reason: string; incident: string | null; manifest: string;
    }>("SELECT * FROM partner_deliveries WHERE partner = ? AND id > ? ORDER BY id LIMIT ?",
      partner, after, limit).map((row) => ({
        id: row.id, partner: row.partner, planFingerprint: row.plan_fingerprint, actor: row.actor,
        createdAt: row.created_at, status: row.status, reason: row.reason, incidentId: row.incident,
        manifest: decode<PartnerDeliveryRecord["manifest"]>(row.manifest),
      }));
  }

  deliveryRows(delivery: string): DeliveryRowRecord[] {
    return this.all<{
      delivery: string; row_key: string; item: string; disclosure: string;
      partition: DeliveryRowRecord["partition"]; document: string;
    }>("SELECT * FROM delivery_rows WHERE delivery = ? ORDER BY row_key", delivery)
      .map((row) => ({
        delivery: row.delivery, rowKey: row.row_key, item: row.item, disclosure: row.disclosure,
        partition: row.partition, document: decode<DeliveryRowRecord["document"]>(row.document),
      }));
  }

  deliveryRowsByItem(item: string): DeliveryRowRecord[] {
    return this.all<{
      delivery: string; row_key: string; item: string; disclosure: string;
      partition: DeliveryRowRecord["partition"]; document: string;
    }>("SELECT * FROM delivery_rows WHERE item = ? ORDER BY delivery, row_key", item)
      .map((row) => ({
        delivery: row.delivery, rowKey: row.row_key, item: row.item, disclosure: row.disclosure,
        partition: row.partition, document: decode<DeliveryRowRecord["document"]>(row.document),
      }));
  }

  deliveryRowsByDisclosure(disclosure: string): DeliveryRowRecord[] {
    return this.all<{
      delivery: string; row_key: string; item: string; disclosure: string;
      partition: DeliveryRowRecord["partition"]; document: string;
    }>("SELECT * FROM delivery_rows WHERE disclosure = ? ORDER BY delivery, row_key", disclosure)
      .map((row) => ({
        delivery: row.delivery, rowKey: row.row_key, item: row.item, disclosure: row.disclosure,
        partition: row.partition, document: decode<DeliveryRowRecord["document"]>(row.document),
      }));
  }

  addHold(hold: DeliveryHold): void {
    this.run(
      "INSERT INTO delivery_holds (id, delivery, row_key, incident, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      hold.id, hold.delivery, hold.rowKey, hold.incident, hold.reason, hold.actor, hold.at,
    );
  }

  holdsForDelivery(delivery: string): DeliveryHold[] {
    return this.all<{
      id: string; delivery: string; row_key: string | null; incident: string | null;
      reason: string; actor: string; at: string;
    }>("SELECT * FROM delivery_holds WHERE delivery = ? ORDER BY id", delivery)
      .map((row) => ({
        id: row.id, delivery: row.delivery, rowKey: row.row_key, incident: row.incident,
        reason: row.reason, actor: row.actor, at: row.at,
      }));
  }

  withholdDelivery(delivery: string): void {
    this.run("UPDATE partner_deliveries SET status = 'withheld' WHERE id = ?", delivery);
  }

  addIncident(incident: IncidentRecord): void {
    this.run(
      `INSERT INTO incidents (id, kind, status, target, note, actor, at, diagnosis, resolution)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      incident.id, incident.kind, incident.status, JSON.stringify(incident.target), incident.note,
      incident.actor, incident.at,
      incident.diagnosis ? JSON.stringify(incident.diagnosis) : null,
      incident.resolution ? JSON.stringify(incident.resolution) : null,
    );
  }

  incident(id: string): IncidentRecord | undefined {
    const row = this.one<{
      id: string; kind: IncidentRecord["kind"]; status: IncidentRecord["status"];
      target: string; note: string; actor: string; at: string;
      diagnosis: string | null; resolution: string | null;
    }>("SELECT * FROM incidents WHERE id = ?", id);
    return row && incidentOf(row);
  }

  incidents(after: string, limit: number): IncidentRecord[] {
    return this.all<{
      id: string; kind: IncidentRecord["kind"]; status: IncidentRecord["status"];
      target: string; note: string; actor: string; at: string;
      diagnosis: string | null; resolution: string | null;
    }>("SELECT * FROM incidents WHERE id > ? ORDER BY id LIMIT ?", after, limit).map(incidentOf);
  }

  resolveIncident(id: string, resolution: NonNullable<IncidentRecord["resolution"]>, status: IncidentRecord["status"]): void {
    this.run("UPDATE incidents SET status = ?, resolution = ? WHERE id = ?",
      status, JSON.stringify(resolution), id);
  }

  ledgerForPartner(partner: string): LedgerEntry[] {
    return this.all<{
      partner: string; delivery: string; row_key: string; item: string; disclosure: string;
      clue: string; cluster: string; facet: string; weight: number; literal: string; at: string;
    }>("SELECT * FROM partner_exposure_ledger WHERE partner = ? ORDER BY at, delivery, row_key", partner)
      .map((row) => ({
        partner: row.partner, delivery: row.delivery, rowKey: row.row_key, item: row.item,
        disclosure: row.disclosure, clue: row.clue, cluster: row.cluster, facet: row.facet,
        weight: row.weight, literal: row.literal, at: row.at,
      }));
  }
}

interface ClueRow {
  id: string; item: string; revision: number; kind: Clue["kind"]; referent: Clue["referent"];
  cluster: string; weight: number; facets: string; start: number; end: number; quote: string;
  note: string; actor: string; created_at: string; status: Clue["status"];
}

function clueOf(row: ClueRow): Clue {
  return {
    id: row.id, itemId: row.item, revision: row.revision, kind: row.kind, referent: row.referent,
    cluster: row.cluster, weight: row.weight, facets: decode<string[]>(row.facets),
    start: row.start, end: row.end, quote: row.quote, note: row.note, actor: row.actor,
    createdAt: row.created_at, status: row.status,
  };
}

interface DisclosureRow {
  id: string; item: string; source_revision: number; text: string; note: string;
  draft_actor: string; created_at: string; status: Disclosure["status"]; version: number;
  masks: string; review: string | null;
}

function disclosureOf(row: DisclosureRow): Disclosure {
  return {
    id: row.id, itemId: row.item, sourceRevision: row.source_revision, text: row.text, note: row.note,
    draftActor: row.draft_actor, createdAt: row.created_at, status: row.status, version: row.version,
    masks: decode<Disclosure["masks"]>(row.masks),
    confirmation: row.review ? decode<Disclosure["confirmation"]>(row.review) : null,
  };
}

function incidentOf(row: {
  id: string; kind: IncidentRecord["kind"]; status: IncidentRecord["status"];
  target: string; note: string; actor: string; at: string;
  diagnosis: string | null; resolution: string | null;
}): IncidentRecord {
  return {
    id: row.id, kind: row.kind, status: row.status, target: decode<Record<string, unknown>>(row.target),
    note: row.note, actor: row.actor, at: row.at,
    diagnosis: row.diagnosis ? decode<IncidentRecord["diagnosis"]>(row.diagnosis) : null,
    resolution: row.resolution ? decode<NonNullable<IncidentRecord["resolution"]>>(row.resolution) : null,
  };
}
