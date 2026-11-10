/**
 * 用已经落盘的同日、同口径快照看板块。不打综合分，也不把净额叫成真实或虚假资金。
 * 掉出前 40 没有后续点，不当成流出。没有成交额序列就不判断放量。
 */
import { crossedLunch, diffusionSignals } from "./analyze.ts";
import type { CatalogFile } from "./catalog.ts";
import type { CaptureSnapshot } from "./types.ts";

export type MonitorKind = "industry" | "concept";
export type MonitorStatus = "aligned" | "diverge" | "thin" | "insufficient" | "stale";

export interface MonitorRow {
  kind: MonitorKind;
  source: string;
  code: string;
  name: string;
  status: MonitorStatus;
  status_label: string;
  main_net: number | null;
  delta_net: number | null;
  points: number;
  from_clock: string | null;
  to_clock: string | null;
  change_pct: number | null;
  price_note: string;
  activity_note: string;
  breadth_note: string;
  diffusion_note: string;
  counter: string[];
  caliber: string;
}

export interface MonitorDiscovery {
  kind: MonitorKind;
  source: "eastmoney";
  code: string;
  name: string;
  first_seen_day: string;
  first_seen_at: string;
  source_created: null;
  note: string;
}

export interface BoardMonitor {
  session_note: string;
  coverage_note: string;
  amount_note: string;
  catalog_note: string;
  rows: MonitorRow[];
  absent: { kind: MonitorKind; source: string; code: string; name: string; note: string }[];
  discoveries: MonitorDiscovery[];
  renames: { kind: MonitorKind; code: string; name: string; previous: string }[];
}

const STATUS_LABEL: Record<MonitorStatus, string> = {
  aligned: "净额与涨跌同向",
  diverge: "净额与涨跌背离",
  thin: "有变化，幅度还小",
  insufficient: "样本不足",
  stale: "快照陈旧",
};

const AMOUNT_NOTE = "现有快照没有同一时点的板块成交额，不能用增量判断放量，也不编造历史基线。";
const COVERAGE_NOTE = "资金行来自净额排序的前 40，不是完整行业或概念宇宙。上涨家数只在行业比较接口按板块代码对得上时才有，缺了就标缺失；这不是逐只成员普查。";

function finite(v: number | null | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function gapMin(a: string, b: string): number | null {
  const ms = Date.parse(b) - Date.parse(a);
  return Number.isFinite(ms) ? ms / 60_000 : null;
}

export function monitorBoards(snaps: CaptureSnapshot[], catalog: CatalogFile, input: { asOf: string; archive: boolean; stale: boolean; closed: boolean }): BoardMonitor {
  const sameDay = snaps.filter((s) => s.date === input.asOf);
  const latest = sameDay.at(-1) ?? null;
  const source = latest?.board_source ?? "none";
  const series = source === "none" ? [] : sameDay.filter((s) => s.board_source === source);
  const switched = sameDay.some((s) => s.board_source !== "none" && s.board_source !== source);
  const session = input.archive || input.closed
    ? `这是 ${input.asOf} 的已存截面，不是当前正在变动的盘中。`
    : input.stale
      ? "最近快照已超过新鲜度窗口，下面不把净额变化说成此刻仍在持续。"
      : `查看日 ${input.asOf} 的同口径快照。供应商统计净额不能证明机构增仓。`;
  const rows = latest && source !== "none" ? rowsOf(series, latest, input.stale) : [];
  return {
    session_note: switched ? `${session} 当天出现过另一种资金口径，净额不跨来源相减。` : session,
    coverage_note: COVERAGE_NOTE,
    amount_note: AMOUNT_NOTE,
    catalog_note: catalogNote(catalog),
    rows,
    absent: absentOf(series),
    discoveries: discoveriesOf(catalog, input.asOf),
    renames: catalog.boards.filter((b) => b.previous_names.length).slice(-8).map((b) => ({
      kind: b.kind, code: b.code, name: b.name, previous: b.previous_names[b.previous_names.length - 1] ?? "",
    })),
  };
}

function rowsOf(series: CaptureSnapshot[], latest: CaptureSnapshot, stale: boolean): MonitorRow[] {
  const kindOf = (kind: MonitorKind) => kind === "industry" ? latest.industry : latest.concept;
  const out: MonitorRow[] = [];
  for (const kind of ["industry", "concept"] as const) {
    for (const row of kindOf(kind)) {
      if (!row.code) continue;
      const points = series.flatMap((s) => {
        const hit = (kind === "industry" ? s.industry : s.concept).find((r) => r.code === row.code);
        return hit ? [{ clock: s.clock.slice(0, 5), at: s.captured_at, net: hit.main_net, pct: hit.change_pct, up: hit.up_count, down: hit.down_count }] : [];
      });
      const nets = points.filter((p) => finite(p.net));
      const first = nets[0];
      const last = nets.at(-1);
      const delta = first && last && first !== last ? last.net! - first.net! : null;
      const pcts = points.filter((p) => finite(p.pct));
      const pctDelta = pcts.length >= 2 ? pcts[pcts.length - 1]!.pct! - pcts[0]!.pct! : null;
      const lunch = points.length >= 2 && crossedLunch(points[0]!.clock, points[points.length - 1]!.clock);
      const gap = points.length >= 2 ? gapMin(points[0]!.at, points[points.length - 1]!.at) : null;
      const windowBad = lunch || (gap != null && (gap < 2 || gap > 40));
      let status: MonitorStatus = "insufficient";
      let price = "涨跌幅缺少可比的两点，不判断同向或背离。";
      const counter: string[] = [];
      if (stale) status = "stale";
      else if (!windowBad && delta != null && pctDelta != null && delta !== 0 && pctDelta !== 0) {
        const same = Math.sign(delta) === Math.sign(pctDelta);
        status = same ? "aligned" : "diverge";
        price = same
          ? "净额变化和涨跌幅同向。这是两张快照的差，不是资金真实或虚假的判定。"
          : "净额变化和涨跌幅方向相反。只记背离，不叫假流入，也不能据此推断谁在买卖。";
      } else if (!windowBad && delta != null && Math.abs(delta) > 0 && Math.abs(delta) < 1.5e8) {
        status = "thin";
        price = pctDelta == null ? "净额有变化，但涨跌幅没有可比的两点。" : "净额变化还不到 1.5 亿元的既有观察阈值。";
      } else if (windowBad) {
        counter.push(lunch ? "比较窗口跨过午休，不把上午累计和下午累计的差当成盘中持续。" : "两点间隔不在 2–40 分钟，不标成盘中持续。");
      } else {
        counter.push(points.length < 2 ? "这个代码在同口径快照里少于两点，不用单次排名代替持续。" : "净额或涨跌幅不足以判断方向。");
      }
      const up = row.up_count;
      const down = row.down_count;
      const breadth = finite(up) && finite(down)
        ? `上涨 ${up} 只、下跌 ${down} 只。这是行业比较接口按代码 ${row.code} 给的家数，不是把前 40 名当成全部成员。`
        : kind === "concept"
          ? "概念板块没有逐成员上涨家数。行业比较接口不覆盖概念，这里不补 0。"
          : "这个行业代码没有对上上涨/下跌家数，标缺失，不当成 0 家。";
      out.push({
        kind, source: latest.board_source, code: row.code, name: row.name || row.code, status, status_label: STATUS_LABEL[status],
        main_net: finite(row.main_net) ? row.main_net : null, delta_net: windowBad ? null : delta, points: points.length,
        from_clock: first?.clock ?? null, to_clock: last && last !== first ? last.clock : null,
        change_pct: finite(row.change_pct) ? row.change_pct : null, price_note: price, activity_note: AMOUNT_NOTE,
        breadth_note: breadth, diffusion_note: diffusionNote(series, kind, row.name), counter, caliber: latest.board_caliber,
      });
    }
  }
  return out;
}

function diffusionNote(series: CaptureSnapshot[], kind: MonitorKind, name: string): string {
  if (kind !== "industry") return "概念扩散不从板块名称去猜成员。没有逐只成分和代码级新增参与者时，不叫全面扩散。";
  const signal = diffusionSignals(series).signals.find((s) => s.industry === name);
  if (signal && signal.new_names.length >= 2 && signal.breadth_now - signal.breadth_prev >= 2) {
    return `涨停池行业名与「${name}」相同，且原龙头仍在、新增 ${signal.new_names.length} 只。这是名称对齐的涨停扩散，不是把同名板块合并成一条资金。`;
  }
  const latest = [...series].reverse().find((s) => s.limit_up_date === s.date && s.limit_ups.some((r) => r.industry === name));
  if (!latest) return "没有同名的涨停行业样本，扩散证据不足，不把板块上涨当成全面扩散。";
  return "同名涨停行业里看不到「原龙头还在且至少新增 2 只」。只有龙头还在或家数没变，不叫全面扩散。";
}

function absentOf(series: CaptureSnapshot[]): BoardMonitor["absent"] {
  const latest = series.at(-1);
  if (!latest || series.length < 2) return [];
  const out: BoardMonitor["absent"] = [];
  for (const kind of ["industry", "concept"] as const) {
    const now = new Set((kind === "industry" ? latest.industry : latest.concept).map((r) => r.code));
    const seen = new Map<string, string>();
    for (const s of series.slice(0, -1)) {
      for (const row of (kind === "industry" ? s.industry : s.concept)) {
        if (row.code && !now.has(row.code)) seen.set(row.code, row.name || row.code);
      }
    }
    for (const [code, name] of seen) {
      out.push({ kind, source: latest.board_source, code, name, note: "曾出现在同口径快照，最新一张前 40 里没有。没有后续点，不当成净额归零或流出。" });
    }
  }
  return out;
}

function catalogNote(catalog: CatalogFile): string {
  const complete = catalog.batches.filter((b) => b.complete);
  if (!complete.length) return "还没有一份点数齐全的东财目录。不能识别全市场新设，前 40 里新出现的名字也不是新概念。数据源没有设立日期。";
  const concepts = catalog.boards.filter((b) => b.kind === "concept" && !b.baseline);
  return concepts.length
    ? "新概念只指完整目录基线之后、后续完整目录里第一次出现的代码。数据源没有给出设立日期，所以标未知，不推测。"
    : "已有完整目录基线。其后还没有新的概念代码。基线里的板块不是新概念。";
}

function discoveriesOf(catalog: CatalogFile, asOf: string): MonitorDiscovery[] {
  return catalog.boards.filter((b) => !b.baseline && b.first_seen_day <= asOf).sort((a, b) => b.first_seen_at.localeCompare(a.first_seen_at)).slice(0, 12).map((b) => ({
    kind: b.kind, source: "eastmoney", code: b.code, name: b.name, first_seen_day: b.first_seen_day, first_seen_at: b.first_seen_at,
    source_created: null,
    note: "这是本系统在完整目录里首次看到这个代码。数据源没有确认设立日期。不在前 40 里也不代表没有资金或已经退出。",
  }));
}
