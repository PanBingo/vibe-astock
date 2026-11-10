/**
 * 行业/概念目录。只在已有采集成功之后、按交易日限次补一份东财分页目录。
 * 读页面不写这个文件。第一份完整目录是基线，不是一批新概念。
 */
import { readJsonIfExists, writeJson } from "../../fsutil.ts";
import { safePath, type ServiceContext } from "../../service.ts";
import { evidenceOf } from "./parse.ts";

export const CATALOG_SCHEMA = 1 as const;
export const CATALOG_TOP_N = 2000;
export const CATALOG_MAX_ATTEMPTS = 2;
export const CATALOG_BACKOFF_MS = 30 * 60_000;

export type CatalogKind = "industry" | "concept";

export interface CatalogBoard {
  source: "eastmoney";
  kind: CatalogKind;
  code: string;
  name: string;
  first_seen_at: string;
  first_seen_day: string;
  last_seen_at: string;
  last_seen_day: string;
  /** 出现在本系统第一份完整目录里。这不是数据源公布的设立日。 */
  baseline: boolean;
  previous_names: string[];
}

export interface CatalogBatchRecord {
  id: string;
  at: string;
  day: string;
  source: "eastmoney";
  kind: CatalogKind;
  total: number | null;
  received: number;
  complete: boolean;
  reason: string | null;
}

export interface CatalogAttempt {
  at: string;
  day: string;
  kind: CatalogKind;
  outcome: "complete" | "incomplete" | "failed";
  reason: string | null;
}

export interface CatalogFile {
  schema: typeof CATALOG_SCHEMA;
  boards: CatalogBoard[];
  batches: CatalogBatchRecord[];
  attempts: CatalogAttempt[];
}

export interface CatalogBatchInput {
  at: string;
  day: string;
  source: "eastmoney";
  kind: CatalogKind;
  total: number | null;
  rows: { code: string; name: string }[];
  complete: boolean;
  reason: string | null;
}

export function emptyCatalog(): CatalogFile {
  return { schema: CATALOG_SCHEMA, boards: [], batches: [], attempts: [] };
}

export function catalogFile(ctx: Pick<ServiceContext, "dataRoot">): string {
  return safePath(ctx, "live-insight", "board-catalog.json");
}

export function readCatalog(ctx: Pick<ServiceContext, "dataRoot">): CatalogFile {
  try {
    const row = readJsonIfExists<CatalogFile>(catalogFile(ctx));
    if (!row || row.schema !== CATALOG_SCHEMA || !Array.isArray(row.boards) || !Array.isArray(row.batches)) return emptyCatalog();
    return { schema: CATALOG_SCHEMA, boards: row.boards, batches: row.batches, attempts: Array.isArray(row.attempts) ? row.attempts : [] };
  } catch {
    return emptyCatalog();
  }
}

export function writeCatalog(ctx: Pick<ServiceContext, "dataRoot">, file: CatalogFile): void {
  writeJson(catalogFile(ctx), file);
}

export function catalogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.VA_BOARD_CATALOG ?? "").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function keyOf(source: string, kind: string, code: string): string {
  return `${source}|${kind}|${code}`;
}

function nameFromNote(note: string | undefined, code: string): string {
  const text = (note ?? "").trim();
  const rank = /^(.*?)\s+排名\s+\d+/.exec(text);
  return (rank?.[1] ?? text).trim() || code;
}

/** 信封里的代码和总数。总数对不上、失败或半份，complete 为 false，调用方不得据此增删板块。 */
export function catalogInputFromEnvelope(env: unknown, kind: CatalogKind, at: string, day: string): CatalogBatchInput {
  const failed = !env || typeof env !== "object" || (env as { status?: string }).status === "failed";
  const partial = !!env && typeof env === "object" && (env as { status?: string }).status === "partial";
  const totalRaw = env && typeof env === "object" ? (env as { extra?: { total?: unknown } }).extra?.total : null;
  const total = typeof totalRaw === "number" && Number.isFinite(totalRaw) ? totalRaw : null;
  const rows: { code: string; name: string }[] = [];
  const seen = new Set<string>();
  if (!failed) {
    for (const e of evidenceOf(env)) {
      const prefix = `${kind}|`;
      if (!e.record_key?.startsWith(prefix)) continue;
      const code = e.record_key.slice(prefix.length).trim();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      rows.push({ code, name: nameFromNote(e.note, code) });
    }
  }
  const reason = failed ? "目录请求失败，不更新板块名单。"
    : partial ? "目录只返回一部分，不把缺页当成退市，也不把已返回的当成新设。"
    : total == null ? "上游没有给出板块总数，不能确认这是全量目录。"
    : rows.length < total ? `上游共 ${total} 个，这次只识别到 ${rows.length} 个，目录不完整。`
    : null;
  return {
    at, day, source: "eastmoney", kind, total, rows,
    complete: !failed && !partial && total != null && total > 0 && rows.length >= total,
    reason,
  };
}

export function applyCatalogBatch(file: CatalogFile, batch: CatalogBatchInput): { file: CatalogFile; added: string[]; renamed: string[] } {
  const record: CatalogBatchRecord = {
    id: `${batch.day}-${batch.kind}-${batch.at}`,
    at: batch.at, day: batch.day, source: batch.source, kind: batch.kind,
    total: batch.total, received: batch.rows.length, complete: batch.complete, reason: batch.reason,
  };
  const outcome: CatalogAttempt["outcome"] = batch.complete ? "complete" : batch.rows.length || batch.total != null ? "incomplete" : "failed";
  const attempts = [...file.attempts, { at: batch.at, day: batch.day, kind: batch.kind, outcome, reason: batch.reason }].slice(-40);
  if (!batch.complete) {
    return { file: { ...file, batches: [...file.batches, record].slice(-40), attempts }, added: [], renamed: [] };
  }
  const prior = file.boards.filter((b) => b.source === batch.source && b.kind === batch.kind);
  const baseline = prior.length === 0;
  const byKey = new Map(file.boards.map((b) => [keyOf(b.source, b.kind, b.code), b]));
  const added: string[] = [];
  const renamed: string[] = [];
  for (const row of batch.rows) {
    const k = keyOf(batch.source, batch.kind, row.code);
    const old = byKey.get(k);
    if (!old) {
      byKey.set(k, {
        source: batch.source, kind: batch.kind, code: row.code, name: row.name || row.code,
        first_seen_at: batch.at, first_seen_day: batch.day, last_seen_at: batch.at, last_seen_day: batch.day,
        baseline, previous_names: [],
      });
      if (!baseline) added.push(row.code);
      continue;
    }
    const nextName = row.name || old.name;
    const previous = nextName !== old.name && old.name ? [...old.previous_names, old.name] : old.previous_names;
    if (nextName !== old.name && old.name) renamed.push(row.code);
    byKey.set(k, { ...old, name: nextName, previous_names: previous, last_seen_at: batch.at, last_seen_day: batch.day });
  }
  return {
    file: { ...file, boards: [...byKey.values()], batches: [...file.batches, record].slice(-40), attempts },
    added, renamed,
  };
}

/** 同一来源、同一类型、同一交易日已有完整目录就不再请求。失败后 30 分钟内、或当天已试满 2 次，也不请求。 */
export function catalogDue(file: CatalogFile, day: string, kind: CatalogKind, nowMs: number): boolean {
  if (file.batches.some((b) => b.complete && b.day === day && b.kind === kind && b.source === "eastmoney")) return false;
  const tries = file.attempts.filter((a) => a.day === day && a.kind === kind);
  if (tries.length >= CATALOG_MAX_ATTEMPTS) return false;
  const last = [...tries].reverse()[0];
  if (last && last.outcome !== "complete" && nowMs - Date.parse(last.at) < CATALOG_BACKOFF_MS) return false;
  return true;
}

export function nextCatalogKind(file: CatalogFile, day: string, nowMs: number): CatalogKind | null {
  if (catalogDue(file, day, "concept", nowMs)) return "concept";
  if (catalogDue(file, day, "industry", nowMs)) return "industry";
  return null;
}

/** 行业名只在东财目录里对应唯一代码时才返回。同名多个代码返回 ambiguous，调用方不得挑一个。 */
export function industryIdentity(file: CatalogFile, name: string): { code: string } | { ambiguous: true } | null {
  const rows = file.boards.filter((b) => b.source === "eastmoney" && b.kind === "industry" && b.name === name);
  if (rows.length === 1) return { code: rows[0]!.code };
  if (rows.length > 1) return { ambiguous: true };
  return null;
}
