/**
 * 시즌 달력 (MCP get_season_keywords): 1~3달 뒤에 검색이 몰릴 시즌 키워드를 미리 찾는다.
 *
 * 정보형 글은 검색이 오르기 몇 주 전에 써 둔 글이 상위 자리를 잡는다 (색인·자리 잡는 시간).
 * 1.3.0부터 계정당 하루 몫의 60% 이상을 시즌·상시 정보형으로 채우는데, 크리에이터 어드바이저 트렌드에는
 * 그런 키워드가 거의 없어서 매일 채울 후보를 여기서 만든다.
 *
 * 1. 다음 1~2달의 씨앗(해마다 돌아오는 일정: 연말정산, 종합소득세, 추석 …)을 고른다
 * 2. discover_keywords와 같은 방식으로 씨앗의 연관 키워드를 받아 검색 추이·문서 수를 본다
 * 3. 24개월 추이가 실제로 '시즌'이고 정점이 1~3달 뒤인 키워드만 남긴다 (씨앗 목록이 틀려도 추이가 거른다)
 * 결과는 하루 한 번 data/season-keywords.json에 남겨 같은 날 다시 부르면 API를 쓰지 않는다.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { analyzeKeywords, type BatchRow } from "./batch.ts";
import { formatSearchCount } from "./brief.ts";
import { fetchTopicKeywords, isSeasonSoon, NAVIGATIONAL_WORDS } from "./discover.ts";
import type { HubConfig } from "./naver-hub.ts";
import { toHintKeyword, type KeywordStat, type SearchAdConfig } from "./naver-searchad.ts";
import { findPivots } from "./pivot.ts";
import { computeSaturation, type SaturationLevel, type TrendSummary } from "./research.ts";
import { normalizeKeyword } from "./sources.ts";

/** 달마다 해마다 돌아오는 일정. 정확한 날짜(설·추석)는 해마다 달라도 추이가 판단하므로 넓게 둔다 */
export const SEASON_SEEDS: Record<number, string[]> = {
  1: ["연말정산", "자동차세 연납", "설 선물", "겨울방학"],
  2: ["졸업식", "입학 준비", "정월대보름", "새학기 준비물"],
  3: ["새학기", "화이트데이", "벚꽃", "미세먼지"],
  4: ["벚꽃 축제", "건강보험료 정산", "중간고사", "봄 나들이"],
  5: ["종합소득세", "근로장려금", "어버이날", "어린이날"],
  6: ["장마", "제습기", "여름휴가", "기말고사"],
  7: ["복날", "재산세", "여름 휴가지", "에어컨"],
  8: ["휴가", "개학", "광복절", "말복"],
  9: ["추석", "추석 선물", "재산세", "환절기"],
  10: ["단풍", "핼러윈", "독감 예방접종", "가을 축제"],
  11: ["수능", "김장", "블랙프라이데이", "빼빼로데이"],
  12: ["크리스마스", "연말정산 미리보기", "송년회", "겨울 축제"],
};

/** 다음 1~2달의 씨앗 (오늘이 12월이면 1·2월) */
export function seasonSeedsFor(today: string, monthsAhead = 2) {
  const month = Number(today.slice(5, 7));
  const months = Array.from({ length: monthsAhead }, (_, i) => ((month + i) % 12) + 1);
  return { months, seeds: months.flatMap((m) => SEASON_SEEDS[m] ?? []) };
}

/** 추이·문서 수까지 조회할 후보 수 (API HUB 호출이 키워드마다 2번) */
export const SEASON_LIMIT = 50;
/** 정점 때 이만큼은 검색돼야 쓸 만하다 (키워드 찾기의 최소 검색량과 같게) */
export const SEASON_MIN_PEAK = 300;
/**
 * 예상 정점 검색량을 지금의 몇 배까지 믿을지. 검색량은 최근 30일(11월 중순~12월 중순)인데 비교 기준 추이는 지난달(11월)이라,
 * 이미 오르기 시작한 키워드는 배율이 부풀려진다 (30배로 두었을 때 연말정산 13만 → 411만). 대략값으로만 쓴다
 */
const MAX_SCALE = 10;
/** 경쟁이 센 시즌 키워드 중 연관어(롱테일)까지 찾아 줄 개수. 키워드마다 검색광고 1~2번 + 문서 수 조회 최대 25번 */
export const SEASON_PIVOTS = 3;
/** 연관어마다 보여 줄 타깃 수 */
const PIVOT_TARGETS = 3;

/** 경쟁이 센 시즌 키워드에서 돌린, 지금 바로 쓸 만한(포화도 기회) 연관어 */
export interface SeasonPivot {
  /** 연관어를 찾은 씨앗 */
  from: string;
  /** searches: 지금 월간 검색량, peakSearches: 씨앗 배율로 늘린 예상 정점 */
  targets: { keyword: string; searches: number; peakSearches: number; blogTotal: number | null }[];
}

export interface SeasonRow {
  keyword: string;
  /** 지금 월간 검색량 (검색광고, 최근 30일). 시즌 전이라 낮다 */
  searches: number | null;
  /** 예상 정점 월간 검색량 (지금 × 가장 최근 정점 달 추이 ÷ 지난달 추이). 모르면 null */
  peakSearches: number | null;
  /** 지난 정점 달 YYYY-MM (다음 시즌은 같은 달) */
  peakMonth: string;
  /** 추이 해석 한 줄 */
  reason: string;
  blogTotal: number | null;
  /** 예상 정점 검색량 기준 포화도 */
  saturation: SaturationLevel | null;
  /** 포화도 기회 + 정점 검색량 SEASON_MIN_PEAK 이상 */
  pick: boolean;
}

export interface SeasonResult {
  /** 찾은 날 (KST) */
  date: string;
  seeds: string[];
  rows: SeasonRow[];
  /** 예전 저장본에는 없다 */
  pivots?: SeasonPivot[];
}

const SATURATION_RANK = { 기회: 0, 보통: 1, 높음: 2 } as const;

/**
 * 씨앗별 후보를 고르게 뽑는다 (한 씨앗이 연관어가 많아 분석 몫을 독차지하지 않게 번갈아).
 * 씨앗이 들어간 연관 키워드만, 사이트 찾기 검색어는 빼고, 검색량 순.
 * 키워드 찾기와 달리 최소 검색량을 두지 않는다: 검색광고 검색량은 최근 30일 값이라 1~2달 뒤가 정점인 키워드는 지금 낮다
 * (2026-12 실측: 자동차세연납 0, 입학준비 70). 다만 '<10'(0)인 연관어는 빼고, 씨앗 자체는 남긴다
 */
export function seasonCandidates(stats: KeywordStat[], seeds: string[], limit = SEASON_LIMIT): KeywordStat[] {
  const seen = new Set<string>();
  const lists = seeds.map((seed) => {
    const seedKey = normalizeKeyword(toHintKeyword(seed));
    return stats
      .filter((s) => {
        const key = normalizeKeyword(s.keyword);
        return key.includes(seedKey) && (key === seedKey || s.totalSearches > 0) && !NAVIGATIONAL_WORDS.some((w) => key.includes(w));
      })
      .sort((a, b) => b.totalSearches - a.totalSearches);
  });
  const picked: KeywordStat[] = [];
  for (let i = 0; picked.length < limit && lists.some((l) => i < l.length); i++) {
    for (const list of lists) {
      const s = list[i];
      if (!s || picked.length >= limit) continue;
      const key = normalizeKeyword(s.keyword);
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(s);
    }
  }
  return picked;
}

/** 예상 정점 월간 검색량: 지금 검색량 × (가장 최근 정점 달 추이 ÷ 지난달 추이). 배율은 1~MAX_SCALE */
export function projectPeakSearches(searches: number | null | undefined, trend: TrendSummary | null): number | null {
  if (!searches || !trend?.peakMonth || !trend.points.length) return null;
  const last = trend.points[trend.points.length - 1]!.ratio;
  const peakMonth = trend.peakMonth.slice(5, 7);
  const recentPeak = [...trend.points].reverse().find((p) => p.month.slice(5, 7) === peakMonth);
  if (!recentPeak || last <= 0) return null;
  return Math.round(searches * Math.min(MAX_SCALE, Math.max(1, recentPeak.ratio / last)));
}

/** 씨앗으로 찾아 '곧 시즌'인 키워드만 남긴다 */
export async function findSeasonKeywords(sources: { searchAd: SearchAdConfig; hub: HubConfig | null }, seeds: string[], today: string): Promise<SeasonResult> {
  const stats = await fetchTopicKeywords(sources.searchAd, seeds);
  const picked = seasonCandidates(stats, seeds);
  // 검색량은 이미 받았으니 API HUB(추이·문서 수)만 조회한다
  const { rows } = await analyzeKeywords({ searchAd: null, hub: sources.hub }, picked.map((s) => s.keyword));
  const seasonRows = toSeasonRows(rows.map((r, i) => ({ ...r, stats: picked[i] ?? null })), today);
  // 시즌 대표 키워드는 거의 문서가 2만 개를 넘는다 (2026-12 실측: 1·2월 시즌 19개 모두 보통·높음). 시즌 키워드가 나온 씨앗 몇 개는
  // 롱테일까지 찾아 둔다. 붙여 쓴 시즌 키워드("연말정산하는법")는 검색광고가 연관어를 거의 안 줘서 씨앗으로 찾는다.
  // 검색광고는 1초 간격 규칙이 있어 차례로 부른다
  const known = new Set(seasonRows.map((r) => normalizeKeyword(r.keyword)));
  const pivots: SeasonPivot[] = [];
  for (const { seed, scale } of seedScales(seeds, seasonRows).slice(0, SEASON_PIVOTS)) {
    const found = await findPivots(sources, seed, { related: stats, range: SEASON_PIVOT_RANGE }).catch(() => []);
    const targets = found
      .map((p) => ({ keyword: p.keyword, searches: p.searches, peakSearches: Math.round(p.searches * scale), blogTotal: p.blogTotal }))
      .filter(
        (t) =>
          !known.has(normalizeKeyword(t.keyword)) &&
          t.peakSearches >= SEASON_MIN_PEAK &&
          computeSaturation(t.peakSearches, t.blogTotal)?.level === "기회",
      )
      .slice(0, PIVOT_TARGETS);
    if (targets.length) pivots.push({ from: seed, targets });
  }
  return { date: today, seeds, rows: seasonRows, pivots };
}

/**
 * 시즌 연관어 검색량 범위 (지금 값). 시즌 전이라 낮게: 정점에는 대개 몇 배로 는다.
 * 3,000회가 넘는 연관어는 시즌 대표 키워드라 문서가 2만 개를 넘는다
 */
const SEASON_PIVOT_RANGE = { minSearches: 30, maxSearches: 3_000 };

/** 시즌 키워드가 나온 씨앗과 그 씨앗의 정점 배율 (그 씨앗 시즌 키워드의 예상 정점 ÷ 지금, 가장 큰 검색량 기준). 정점이 가까운 순 */
export function seedScales(seeds: string[], rows: SeasonRow[]) {
  return seeds.flatMap((seed) => {
    const key = normalizeKeyword(toHintKeyword(seed));
    const row = rows.find((r) => normalizeKeyword(r.keyword).includes(key) && r.searches && r.peakSearches);
    return row ? [{ seed, scale: row.peakSearches! / row.searches!, order: rows.indexOf(row) }] : [];
  }).sort((a, b) => a.order - b.order);
}

/** 분석 결과 중 '곧 시즌'(정점 1~3달 뒤)만. 추천 → 정점이 가까운 순 → 포화도 → 예상 정점 검색량 */
export function toSeasonRows(rows: BatchRow[], today: string): SeasonRow[] {
  const month = Number(today.slice(5, 7));
  const ahead = (peak: string) => (Number(peak.slice(5, 7)) - month + 12) % 12;
  return rows
    .filter((r) => isSeasonSoon(r.trend, today) && r.trend?.peakMonth)
    .map((r): SeasonRow => {
      const searches = r.stats?.totalSearches ?? null;
      const peakSearches = projectPeakSearches(searches, r.trend);
      const saturation = computeSaturation(peakSearches ?? searches, r.blogTotal)?.level ?? null;
      return {
        keyword: r.keyword,
        searches,
        peakSearches,
        peakMonth: r.trend!.peakMonth!,
        reason: r.trend!.reason,
        blogTotal: r.blogTotal,
        saturation,
        pick: saturation === "기회" && (peakSearches ?? 0) >= SEASON_MIN_PEAK,
      };
    })
    .sort(
      (a, b) =>
        Number(b.pick) - Number(a.pick) ||
        ahead(a.peakMonth) - ahead(b.peakMonth) ||
        (a.saturation ? SATURATION_RANK[a.saturation] : 3) - (b.saturation ? SATURATION_RANK[b.saturation] : 3) ||
        (b.peakSearches ?? b.searches ?? 0) - (a.peakSearches ?? a.searches ?? 0),
    );
}

const FILE = "season-keywords.json";

/** 오늘 찾은 결과 (씨앗이 같을 때만). 없으면 null */
export async function readSeasonCache(dataDir: string, today: string, seeds: string[]): Promise<SeasonResult | null> {
  try {
    const cached = JSON.parse(await readFile(path.join(dataDir, FILE), "utf8")) as SeasonResult;
    return cached.date === today && cached.seeds.join("\n") === seeds.join("\n") && Array.isArray(cached.rows) ? cached : null;
  } catch {
    return null;
  }
}

export async function writeSeasonCache(dataDir: string, result: SeasonResult) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, FILE), JSON.stringify(result, null, 2));
}

/** get_season_keywords 결과 글. draftsOf로 이미 초안이 있는 키워드를 표시하고 추천에서 뺀다 */
export function formatSeasonTable(result: SeasonResult, draftsOf: (keyword: string) => string[] = () => []) {
  const month = Number(result.date.slice(5, 7));
  const peakLabel = (peak: string) => {
    const m = Number(peak.slice(5, 7));
    return `${m}월 (${(m - month + 12) % 12}달 뒤)`;
  };
  const rows = result.rows.map((r) => ({ ...r, drafts: draftsOf(r.keyword).length }));
  const picks = rows.filter((r) => r.pick && !r.drafts);
  const pivots = (result.pivots ?? [])
    .map((p) => ({ ...p, targets: p.targets.filter((t) => !draftsOf(t.keyword).length) }))
    .filter((p) => p.targets.length);
  const lines = [
    `# 시즌 달력 (${result.date} 기준, 씨앗: ${result.seeds.join(", ")})`,
    "",
    "1~3달 뒤에 해마다 검색이 몰리는 키워드입니다. 지금 써 두면 시즌이 올 때 상위 자리를 잡고 있습니다.",
    `추천(정점 예상 검색량 기준 포화도 기회 + 정점 월 ${SEASON_MIN_PEAK}회 이상, 초안 없음): ${picks.length ? picks.map((r) => r.keyword).join(", ") : "없음"}`,
    "검색량은 지금(최근 30일) 값이라 시즌 전에는 낮습니다. '정점 예상'은 지난 시즌 추이로 늘린 대략값이고 포화도도 그 값으로 봅니다.",
    "",
  ];
  if (pivots.length) {
    lines.push(
      "## 바로 쓸 연관어 (시즌 씨앗의 롱테일, 정점 예상 기준 포화도 기회)",
      "",
      ...pivots.map(
        (p) =>
          `- ${p.from} → ${p.targets
            .map(
              (t) =>
                `${t.keyword} (월 ${formatSearchCount(t.searches)} → 정점 약 ${formatSearchCount(t.peakSearches)}회·문서 ${t.blogTotal === null ? "-" : t.blogTotal.toLocaleString("ko-KR")})`,
            )
            .join(" / ")}`,
      ),
      "",
    );
  }
  if (!rows.length) {
    lines.push("곧 시즌인 키워드를 찾지 못했습니다. seeds로 다른 씨앗(분야 주제)을 넣어 다시 부르세요.");
    return lines.join("\n");
  }
  lines.push(
    "| 추천 | 키워드 | 정점 | 월간 검색량 (지금 → 정점 예상) | 블로그 문서 수 | 포화도 | 초안 |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.pick && !r.drafts ? "★" : ""} | ${r.keyword} | ${peakLabel(r.peakMonth)} | ${r.searches === null ? "-" : formatSearchCount(r.searches)}${
          r.peakSearches !== null && r.peakSearches !== r.searches ? ` → ${formatSearchCount(r.peakSearches)}` : ""
        } | ${
          r.blogTotal === null ? "-" : r.blogTotal.toLocaleString("ko-KR")
        } | ${r.saturation ?? "-"} | ${r.drafts ? `✓ ${r.drafts}개` : ""} |`,
    ),
    "",
    "다음 할 일: 계정 몫의 정보형 자리에 '바로 쓸 연관어'와 ★ 키워드를 먼저, life=season으로 assign_account_keywords에 넘깁니다 (분야는 키워드에 맞는 네이버 블로그 주제. 시즌 키워드는 같은 주제라도 각도가 다르면 여러 편 써도 되므로 event는 넣지 않습니다). 모자라면 표에서 정점이 가까운 것을 find_pivot_keywords로 연관어를 찾아 씁니다.",
  );
  return lines.join("\n");
}
