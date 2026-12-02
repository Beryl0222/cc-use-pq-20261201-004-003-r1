import { createHash } from "node:crypto";
import type { DeidPayloadRow } from "./model.js";

export interface DeidReceipt {
  sha256: string;
  bytes: number;
}

/**
 * 合作方交付文件只包含脱敏后的行：不带来源问句编号、家族、批次、分组、
 * 线索或身份簇等任何跨批次标记。行号仅为批内顺序号。
 */
export function packDeidRows(rows: readonly DeidPayloadRow[]): { text: string; receipt: DeidReceipt } {
  const text = rows.map((row) => JSON.stringify(row) + "\n").join("");
  return {
    text,
    receipt: {
      sha256: createHash("sha256").update(text, "utf8").digest("hex"),
      bytes: Buffer.byteLength(text, "utf8"),
    },
  };
}

export function packAvailable(rows: readonly DeidPayloadRow[]): string {
  return rows.map((row) => JSON.stringify(row) + "\n").join("");
}
