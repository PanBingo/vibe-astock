// 板块监控与概念目录：夹具不进生产，读接口不写盘。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { ServiceContext } from "../src/service.ts";
import { applyCatalogBatch, catalogDue, catalogInputFromEnvelope, emptyCatalog, industryIdentity, readCatalog, writeCatalog } from "../src/finance/live_insight/catalog.ts";
import { monitorBoards } from "../src/finance/live_insight/board_monitor.ts";
import type { CaptureSnapshot } from "../src/finance/live_insight/types.ts";
import { buildLiveInsightView } from "../src/finance/live_insight/view.ts";
import { limitWatchView } from "../src/finance/limit_watch/view.ts";
import { assessJoint, type JointContext } from "../src/finance/limit_watch/joint.ts";

const DAY = "2026-10-12";
const signal = new AbortController().signal;

function ctx(): ServiceContext {
  return { repoRoot: process.cwd(), dataRoot: fs.mkdtempSync(path.join(os.tmpdir(), "vra-board-")), python: "python3", node: process.execPath };
}

function board(code: string, name: string, net: number, pct: number, up: number | null = null, down: number | null = null) {
  return { code, name, rank: 1, main_net: net, main_pct: null, change_pct: pct, up_count: up, down_count: down, leader: null };
}

function snap(over: Partial<CaptureSnapshot> = {}): CaptureSnapshot {
  return {
    schema: 1, date: DAY, captured_at: `${DAY}T02:00:00.000Z`, clock: "10:00:00", phase: "morning", trading_day: true,
    board_source: "eastmoney", board_caliber: "东财主力净额", industry: [board("BK1", "测试行业", 1e8, 0.4, 10, 2)],
    concept: [board("BK9", "测试概念", 2e8, 0.6)], breadth: null, indexes: [], limit_ups: [], limit_up_date: DAY,
    flows: [], leader_concepts: [], live: null, live_reason: null, gaps: [], ...over,
  };
}

test("资金同向、背离、掉出前40、跨来源、午休和陈旧", () => {
  const a = snap();
  const b = snap({
    captured_at: `${DAY}T02:12:00.000Z`, clock: "10:12:00",
    industry: [board("BK1", "测试行业", 3e8, 1.2, 12, 2)],
    concept: [board("BK9", "测试概念", 0.4e8, 1.4)],
  });
  const view = monitorBoards([a, b], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  const industry = view.rows.find((r) => r.code === "BK1")!;
  const concept = view.rows.find((r) => r.code === "BK9")!;
  assert.equal(industry.status, "aligned");
  assert.match(industry.price_note, /不是资金真实或虚假/);
  assert.match(industry.breadth_note, /上涨 12/);
  assert.equal(concept.status, "diverge");
  assert.match(concept.price_note, /不叫假流入/);
  assert.match(view.amount_note, /不能用增量判断放量/);
  assert.match(concept.breadth_note, /不补 0/);

  const dropped = monitorBoards([
    a,
    snap({ captured_at: `${DAY}T02:12:00.000Z`, clock: "10:12:00", concept: [] }),
  ], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  assert.equal(dropped.absent.length, 1);
  assert.match(dropped.absent[0]!.note, /不当成净额归零或流出/);
  assert.equal(dropped.rows.some((r) => r.code === "BK9"), false);

  const mixed = monitorBoards([
    a,
    snap({ captured_at: `${DAY}T02:12:00.000Z`, clock: "10:12:00", board_source: "sina", board_caliber: "新浪流入减流出", industry: [board("S1", "测试行业", 9e8, 3, 1, 1)] }),
  ], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  assert.match(mixed.session_note, /不跨来源相减/);
  assert.equal(mixed.rows.some((r) => r.code === "BK1"), false);
  assert.equal(mixed.rows.find((r) => r.code === "S1")?.points, 1);

  const lunch = monitorBoards([
    snap({ clock: "11:20:00", captured_at: `${DAY}T03:20:00.000Z` }),
    snap({ clock: "13:10:00", captured_at: `${DAY}T05:10:00.000Z`, industry: [board("BK1", "测试行业", 4e8, 2, 12, 2)] }),
  ], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  assert.match(lunch.rows.find((r) => r.code === "BK1")?.counter.join("") ?? "", /午休/);
  assert.equal(lunch.rows.find((r) => r.code === "BK1")?.delta_net, null);

  const stale = monitorBoards([a, b], emptyCatalog(), { asOf: DAY, archive: false, stale: true, closed: false });
  assert.equal(stale.rows.find((r) => r.code === "BK1")?.status, "stale");
});

test("只有龙头不算全面扩散；上涨家数缺失不补 0", () => {
  const leader = { code: "600001", name: "测试龙头", industry: "测试行业", limit_days: 2, first_seal: "09:35:00", seal_fund: null, pct: 10, amount: null };
  const a = snap({ limit_ups: [leader] });
  const b = snap({ captured_at: `${DAY}T02:12:00.000Z`, clock: "10:12:00", limit_ups: [leader], industry: [board("BK1", "测试行业", 3e8, 1.2, null, null)] });
  const only = monitorBoards([a, b], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  assert.match(only.rows.find((r) => r.code === "BK1")?.diffusion_note ?? "", /不叫全面扩散/);
  assert.match(only.rows.find((r) => r.code === "BK1")?.breadth_note ?? "", /标缺失/);

  const extra = { code: "600002", name: "测试跟风甲", industry: "测试行业", limit_days: 1, first_seal: "10:05:00", seal_fund: null, pct: 10, amount: null };
  const third = { code: "600003", name: "测试跟风乙", industry: "测试行业", limit_days: 1, first_seal: "10:06:00", seal_fund: null, pct: 10, amount: null };
  const spread = monitorBoards([
    a,
    snap({ captured_at: `${DAY}T02:12:00.000Z`, clock: "10:12:00", limit_ups: [leader, extra, third], industry: [board("BK1", "测试行业", 3e8, 1.2, 8, 1)] }),
  ], emptyCatalog(), { asOf: DAY, archive: false, stale: false, closed: false });
  assert.match(spread.rows.find((r) => r.code === "BK1")?.diffusion_note ?? "", /新增/);
});

test("不完整目录不增删；基线、重启、改名、同名不同代码和真正的新代码", () => {
  const root = ctx();
  const partial = catalogInputFromEnvelope({
    status: "partial", extra: { total: 3 },
    missing: [{ reason: "分页中途断了" }],
    evidence: [{ field: "board_main_net_today", value: 1, record_key: "concept|BK9", note: "测试概念 排名 1" }],
  }, "concept", `${DAY}T02:00:00.000Z`, DAY);
  assert.equal(partial.complete, false);
  let file = applyCatalogBatch(emptyCatalog(), partial).file;
  assert.equal(file.boards.length, 0);
  assert.equal(catalogDue(file, DAY, "concept", Date.parse(`${DAY}T02:10:00.000Z`)), false);

  const base = catalogInputFromEnvelope({
    status: "ok", extra: { total: 2 },
    evidence: [
      { field: "board_main_net_today", value: 1, record_key: "concept|BK1", note: "测试甲 排名 1" },
      { field: "board_main_net_today", value: 1, record_key: "concept|BK2", note: "测试乙 排名 2" },
    ],
  }, "concept", `${DAY}T03:00:00.000Z`, DAY);
  assert.equal(base.complete, true);
  const first = applyCatalogBatch(emptyCatalog(), base);
  assert.deepEqual(first.added, []);
  assert.ok(first.file.boards.every((b) => b.baseline));
  writeCatalog(root, first.file);
  const reloaded = readCatalog(root);
  assert.equal(reloaded.boards.length, 2);

  const renamed = applyCatalogBatch(reloaded, catalogInputFromEnvelope({
    status: "ok", extra: { total: 2 },
    evidence: [
      { field: "board_main_net_today", value: 1, record_key: "concept|BK1", note: "测试甲改名 排名 1" },
      { field: "board_main_net_today", value: 1, record_key: "concept|BK2", note: "测试乙 排名 2" },
    ],
  }, "concept", `${DAY}T08:00:00.000Z`, "2026-10-13"));
  assert.deepEqual(renamed.added, []);
  assert.deepEqual(renamed.renamed, ["BK1"]);
  assert.equal(renamed.file.boards.find((b) => b.code === "BK1")?.baseline, true);

  const twin = applyCatalogBatch(renamed.file, catalogInputFromEnvelope({
    status: "ok", extra: { total: 2 },
    evidence: [
      { field: "board_main_net_today", value: 1, record_key: "industry|BK1", note: "测试行业 排名 1" },
      { field: "board_main_net_today", value: 1, record_key: "industry|BK8", note: "测试行业 排名 2" },
    ],
  }, "industry", `${DAY}T08:05:00.000Z`, "2026-10-13"));
  const ident = industryIdentity(twin.file, "测试行业");
  assert.equal(!!ident && "ambiguous" in ident, true);
  const joint = assessJoint({
    symbol: "600001", name: "测试甲", industry: "测试行业", status: "active", entries: 1, latest_entry: DAY,
    launch_dates: [DAY], missing_launch: false, marks: [], tendency: "insufficient", tendency_text: "样本不足。",
    evidence: [], counter: [], sample_bars: 0, uncertainty: "夹具。", unconfirmed: false,
    quote_fetched_at: null, quote_last_date: null, stale: false, gaps: [],
  }, { as_of: DAY, clock: "18:00:00", session: "closed", snapshot_date: DAY, historical: false, stale: false, stale_text: null, snaps: [], emotion: null, emotion_note: null, catalog: twin.file } satisfies JointContext);
  assert.equal(joint.status, "insufficient");
  assert.match(JSON.stringify(joint), /同名不能混并/);

  const found = applyCatalogBatch(renamed.file, catalogInputFromEnvelope({
    status: "ok", extra: { total: 3 },
    evidence: [
      { field: "board_main_net_today", value: 1, record_key: "concept|BK1", note: "测试甲改名 排名 1" },
      { field: "board_main_net_today", value: 1, record_key: "concept|BK2", note: "测试乙 排名 2" },
      { field: "board_main_net_today", value: 1, record_key: "concept|BK3", note: "测试新概念 排名 3" },
    ],
  }, "concept", "2026-10-13T08:10:00.000Z", "2026-10-13"));
  assert.deepEqual(found.added, ["BK3"]);
  assert.equal(found.file.boards.find((b) => b.code === "BK3")?.baseline, false);
  const shown = monitorBoards([], found.file, { asOf: "2026-10-13", archive: true, stale: false, closed: true });
  assert.equal(shown.discoveries[0]?.code, "BK3");
  assert.equal(shown.discoveries[0]?.source_created, null);
  assert.match(shown.catalog_note, /未知|不推测|首次/);
  assert.equal(catalogDue(found.file, "2026-10-13", "concept", Date.parse("2026-10-13T09:00:00.000Z")), false);

  const limited = catalogInputFromEnvelope({ status: "failed", errors: [{ error: "429 限流" }] }, "concept", "2026-10-14T01:00:00.000Z", "2026-10-14");
  assert.equal(limited.complete, false);
  const afterLimit = applyCatalogBatch(found.file, limited).file;
  assert.equal(afterLimit.boards.length, found.file.boards.length);

  const before = fs.readFileSync(path.join(root.dataRoot, "live-insight", "board-catalog.json"));
  buildLiveInsightView(root, DAY, new Date(`${DAY}T02:20:00.000Z`));
  limitWatchView(root, {}, signal, new Date("2026-11-07T04:00:00.000Z"));
  assert.equal(fs.readFileSync(path.join(root.dataRoot, "live-insight", "board-catalog.json")).equals(before), true);
  fs.rmSync(root.dataRoot, { recursive: true, force: true });
});
