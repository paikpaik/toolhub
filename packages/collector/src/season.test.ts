import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { BatchRow } from "./batch.ts";
import type { KeywordStat } from "./naver-searchad.ts";
import type { TrendPoint } from "./naver-hub.ts";
import type { TrendSummary } from "./research.ts";
import {
  formatSeasonTable,
  projectPeakSearches,
  readSeasonCache,
  SEASON_SEEDS,
  seasonCandidates,
  seasonSeedsFor,
  seedScales,
  toSeasonRows,
  writeSeasonCache,
  type SeasonRow,
} from "./season.ts";

const stat = (keyword: string, totalSearches: number): KeywordStat => ({ keyword, pcSearches: 0, mobileSearches: 0, totalSearches, competition: "낮음", monthlyClicks: 0 });

/** 2024-12 ~ 2026-11 월별 추이. peakMonth(MM) 달은 peak, 지난달(11월)은 last, 나머지는 10 */
function points(peakMonth: string, peak: number, last: number): TrendPoint[] {
  return Array.from({ length: 24 }, (_, i) => {
    const d = new Date(Date.UTC(2024, 11 + i, 1));
    const month = d.toISOString().slice(0, 7);
    return { month, ratio: i === 23 ? last : month.endsWith(`-${peakMonth}`) ? peak : 10 };
  });
}
const seasonTrend = (peakMonth: string, peak = 100, last = 10): TrendSummary => ({
  points: points(peakMonth, peak, last),
  label: "시즌",
  reason: "해마다 몰림",
  recentChange: 0,
  peakMonth: `2026-${peakMonth}`,
});
const row = (keyword: string, searches: number, trend: TrendSummary | null, blogTotal: number | null): BatchRow => ({
  keyword,
  stats: stat(keyword, searches),
  trend,
  blogTotal,
  saturation: null,
  drafts: [],
});

describe("시즌 달력", () => {
  it("다음 1~2달 씨앗 (12월이면 1·2월, 해 넘김)", () => {
    assert.deepEqual(seasonSeedsFor("2026-12-17").months, [1, 2]);
    assert.deepEqual(seasonSeedsFor("2026-12-17").seeds, [...SEASON_SEEDS[1]!, ...SEASON_SEEDS[2]!]);
    assert.deepEqual(seasonSeedsFor("2026-05-02", 1).months, [6]);
  });

  it("후보: 씨앗이 들어간 것만, 씨앗별로 번갈아, '<10' 연관어는 빼고 씨앗 자체는 남긴다", () => {
    const stats = [
      stat("연말정산", 137000),
      stat("연말정산기간", 47200),
      stat("연말정산하는법", 2420),
      stat("연말정산방법", 0),
      stat("자동차세연납", 0),
      stat("자동차세연납방법", 60),
      stat("자동차세 연납 홈페이지", 500),
      stat("겨울왕국", 9000),
    ];
    assert.deepEqual(
      seasonCandidates(stats, ["연말정산", "자동차세 연납"], 5).map((s) => s.keyword),
      ["연말정산", "자동차세연납방법", "연말정산기간", "자동차세연납", "연말정산하는법"],
    );
  });

  it("예상 정점 검색량: 가장 최근 정점 달 ÷ 지난달, 1~10배, 모르면 null", () => {
    assert.equal(projectPeakSearches(1000, seasonTrend("01", 80, 20)), 4000);
    assert.equal(projectPeakSearches(1000, seasonTrend("01", 100, 1)), 10000);
    assert.equal(projectPeakSearches(1000, seasonTrend("01", 5, 20)), 1000);
    assert.equal(projectPeakSearches(0, seasonTrend("01")), null);
    assert.equal(projectPeakSearches(1000, seasonTrend("01", 100, 0)), null);
    assert.equal(projectPeakSearches(1000, null), null);
  });

  it("곧 시즌인 것만, 정점 예상으로 포화도, 추천 → 정점 가까운 순 → 포화도 → 예상 검색량", () => {
    const rows = toSeasonRows(
      [
        row("연말정산기간", 47200, seasonTrend("01"), 591804),
        row("연말정산 월세 공제", 200, seasonTrend("01"), 3000),
        row("새학기 준비물 목록", 150, seasonTrend("02"), 4000),
        row("자동차세연납", 0, seasonTrend("01"), 71107),
        row("겨울방학 캠프", 4000, seasonTrend("12"), 1000),
        row("유행어", 500, { ...seasonTrend("01"), label: "급등 이력" }, 100),
        row("작은 시즌", 20, seasonTrend("01"), 50),
      ],
      "2026-12-17",
    );
    assert.deepEqual(
      rows.map((r) => [r.keyword, r.peakSearches, r.saturation, r.pick]),
      [
        ["연말정산 월세 공제", 2000, "기회", true],
        ["새학기 준비물 목록", 1500, "기회", true],
        ["작은 시즌", 200, "기회", false],
        ["연말정산기간", 472000, "높음", false],
        ["자동차세연납", null, null, false],
      ],
    );
  });

  it("씨앗 배율: 시즌 키워드가 나온 씨앗만, 정점 가까운 순", () => {
    const rows: SeasonRow[] = [
      { keyword: "연말정산하는법", searches: 2420, peakSearches: 24200, peakMonth: "2026-01", reason: "", blogTotal: 1, saturation: "보통", pick: false },
      { keyword: "유치원졸업식", searches: 1890, peakSearches: 3780, peakMonth: "2026-02", reason: "", blogTotal: 1, saturation: "높음", pick: false },
      { keyword: "자동차세연납", searches: 0, peakSearches: null, peakMonth: "2026-01", reason: "", blogTotal: 1, saturation: null, pick: false },
    ];
    assert.deepEqual(seedScales(["졸업식", "자동차세 연납", "연말정산", "설 선물"], rows), [
      { seed: "연말정산", scale: 10, order: 0 },
      { seed: "졸업식", scale: 2, order: 1 },
    ]);
  });

  it("표: 지금 → 정점 예상, 바로 쓸 연관어, 초안 있는 키워드는 추천·연관어에서 뺀다", () => {
    const result = {
      date: "2026-12-17",
      seeds: ["연말정산"],
      rows: toSeasonRows([row("연말정산 월세 공제", 200, seasonTrend("01"), 3000), row("연말정산 부양가족", 300, seasonTrend("02"), 2000)], "2026-12-17"),
      pivots: [
        {
          from: "연말정산",
          targets: [
            { keyword: "더존연말정산교육", searches: 980, peakSearches: 9800, blogTotal: 3209 },
            { keyword: "이미 쓴 연관어", searches: 100, peakSearches: 1000, blogTotal: 10 },
          ],
        },
      ],
    };
    const text = formatSeasonTable(result, (k) => (k === "연말정산 부양가족" || k === "이미 쓴 연관어" ? ["a.md"] : []));
    assert.match(text, /초안 없음\): 연말정산 월세 공제\n/);
    assert.match(text, /- 연말정산 → 더존연말정산교육 \(월 980 → 정점 약 9,800회·문서 3,209\)\n/);
    assert.doesNotMatch(text, /이미 쓴 연관어/);
    assert.match(text, /\| ★ \| 연말정산 월세 공제 \| 1월 \(1달 뒤\) \| 200 → 2,000 \|/);
    assert.match(text, /\|  \| 연말정산 부양가족 \| 2월 \(2달 뒤\) \| 300 → 3,000 \|.*✓ 1개 \|/);
    assert.match(text, /life=season/);
    assert.match(formatSeasonTable({ ...result, rows: [], pivots: [] }), /찾지 못했습니다/);
  });

  it("저장: 같은 날·같은 씨앗만 다시 쓴다", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "toolhub-season-"));
    try {
      const result = { date: "2026-12-17", seeds: ["연말정산", "설 선물"], rows: [], pivots: [] };
      assert.equal(await readSeasonCache(dir, "2026-12-17", result.seeds), null);
      await writeSeasonCache(dir, result);
      assert.deepEqual(await readSeasonCache(dir, "2026-12-17", result.seeds), result);
      assert.equal(await readSeasonCache(dir, "2026-12-18", result.seeds), null);
      assert.equal(await readSeasonCache(dir, "2026-12-17", ["연말정산"]), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
