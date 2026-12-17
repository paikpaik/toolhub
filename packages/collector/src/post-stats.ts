/**
 * 글별 성과 (MCP record_post_stats·get_post_performance): 크리에이터 어드바이저의 글별 조회수를 초안과 이어,
 * 어떤 글(수명·분야·형식·올린 시간)이 실제로 읽히는지 본다.
 *
 * 2026-12 수익 하락을 진단할 때 글별 성과가 없어 7일 합계와 추측으로만 판단했다. 그래서 사용자가 주 1회 계정마다
 * 조회수 순위(캡처·복사 글)를 주면 Claude가 제목·조회수를 뽑아 넣고, 여기서 제목을 그 계정 초안의 제목 후보와 맞춘다.
 * 수명·올린 시간은 1.4.0부터 save_draft가 계정 계획에서 상태 기록(draft-status)에 남긴다. 그 전 초안은 '모름'이다.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { KeywordLife } from "./account-plan.ts";
import { textSimilarity, type BlogAccount } from "./accounts.ts";
import type { DraftStatusMap } from "./draft-status.ts";

export interface PostViews {
  /** 발행한 글 제목 (어드바이저에 보이는 그대로) */
  title: string;
  /** 기간 안의 조회수 */
  views: number;
}

export interface PostStatEntry extends PostViews {
  /** 맞춘 초안 파일. 못 찾으면 null */
  draft: string | null;
}

export interface PostStatRecord {
  /** 계정 id */
  account: string;
  /** 기간 YYYY-MM-DD */
  start: string;
  end: string;
  /** 기록한 시각 (ISO) */
  recordedAt: string;
  posts: PostStatEntry[];
}

/** 초안 하나의 제목 후보 (맞추기 대상) */
export interface DraftTitles {
  file: string;
  titles: string[];
}

/** 같은 제목으로 볼 겹침 (두 글자 묶음 자카드). 발행할 때 제목을 조금 고쳐도 맞도록 제목 점검(0.5)보다 낮게 */
export const TITLE_MATCH = 0.45;

const bare = (s: string) => s.replace(/[\s"'“”‘’!?.,·…:;()[\]{}<>~\-|/]/g, "").toLowerCase();

/** 제목에 가장 가까운 초안. 같거나 한쪽이 다른 쪽을 품으면 1, 아니면 두 글자 묶음 겹침. TITLE_MATCH 아래면 null */
export function matchDraft(title: string, drafts: DraftTitles[]): string | null {
  const t = bare(title);
  if (!t) return null;
  let best: { file: string; score: number } | null = null;
  for (const d of drafts) {
    for (const candidate of d.titles) {
      const c = bare(candidate);
      if (!c) continue;
      const score = c === t || (c.length >= 8 && t.includes(c)) || (t.length >= 8 && c.includes(t)) ? 1 : textSimilarity(t, c);
      if (!best || score > best.score) best = { file: d.file, score };
    }
  }
  return best && best.score >= TITLE_MATCH ? best.file : null;
}

/** 기록을 더한다. 같은 계정·같은 기간 기록은 바꾼다 (다시 넣어도 두 번 세지 않음) */
export function upsertRecord(records: PostStatRecord[], record: PostStatRecord) {
  const same = (r: PostStatRecord) => r.account === record.account && r.start === record.start && r.end === record.end;
  return [...records.filter((r) => !same(r)), record].sort((a, b) => a.start.localeCompare(b.start) || a.account.localeCompare(b.account));
}

const FILE = "post-stats.json";

export async function readPostStats(dataDir: string): Promise<PostStatRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dataDir, FILE), "utf8"));
    return Array.isArray(parsed?.records) ? parsed.records : [];
  } catch {
    return [];
  }
}

export async function writePostStats(dataDir: string, records: PostStatRecord[]) {
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, FILE);
  await writeFile(`${file}.tmp`, JSON.stringify({ records }, null, 2));
  await rename(`${file}.tmp`, file);
}

/** 초안 파일에서 읽은 정보 (파일 이름의 발행일·형식) */
export interface DraftInfo {
  date: string | null;
  format: string | null;
}

/** 글 하나의 합친 성과 (여러 기간 조회수 합) */
export interface PostPerformance {
  key: string;
  account: string;
  title: string;
  draft: string | null;
  views: number;
  /** 기록된 기간 수 */
  periods: number;
  life: KeywordLife | null;
  topic: string | null;
  format: string | null;
  slot: string | null;
  date: string | null;
}

/** 기록을 글별로 합친다. 초안과 맞춘 글은 초안으로, 못 맞춘 글은 제목으로 묶는다 */
export function collectPosts(records: PostStatRecord[], statuses: DraftStatusMap, drafts: Map<string, DraftInfo>): PostPerformance[] {
  const posts = new Map<string, PostPerformance>();
  for (const record of records) {
    for (const p of record.posts) {
      const key = p.draft ? `draft:${p.draft}` : `title:${record.account}:${bare(p.title)}`;
      const current = posts.get(key);
      if (current) {
        current.views += p.views;
        current.periods += 1;
        continue;
      }
      const status = p.draft ? statuses[p.draft] : undefined;
      const info = p.draft ? drafts.get(p.draft) : undefined;
      posts.set(key, {
        key,
        account: record.account,
        title: p.title,
        draft: p.draft,
        views: p.views,
        periods: 1,
        life: status?.life ?? null,
        topic: status?.topic ?? null,
        format: info?.format ?? null,
        slot: status?.slot ?? null,
        date: info?.date ?? null,
      });
    }
  }
  return [...posts.values()];
}

export interface PerformanceGroup {
  label: string;
  posts: number;
  views: number;
  /** 글당 조회수 (반올림) */
  average: number;
}

/** 글을 묶어 글당 조회수가 높은 순으로 */
export function groupPerformance(posts: PostPerformance[], labelOf: (p: PostPerformance) => string): PerformanceGroup[] {
  const groups = new Map<string, { posts: number; views: number }>();
  for (const p of posts) {
    const label = labelOf(p);
    const g = groups.get(label) ?? { posts: 0, views: 0 };
    g.posts += 1;
    g.views += p.views;
    groups.set(label, g);
  }
  return [...groups.entries()]
    .map(([label, g]) => ({ label, ...g, average: Math.round(g.views / g.posts) }))
    .sort((a, b) => b.average - a.average || b.posts - a.posts);
}

export const lifeName = (life: KeywordLife | null) => (life === "issue" ? "이슈" : life === "season" ? "시즌" : life === "steady" ? "상시" : "모름");
const formatName = (format: string | null) => (format === "home" ? "홈판형" : format === "search" ? "검색형" : "모름");

const groupLine = (groups: PerformanceGroup[]) => groups.map((g) => `${g.label} ${g.average.toLocaleString("ko-KR")} (${g.posts}편)`).join(" · ");

/** get_post_performance 결과 글: 계정마다 수명·분야·형식·올린 시간별 글당 조회수와 상·하위 글 */
export function formatPerformance(accounts: BlogAccount[], records: PostStatRecord[], posts: PostPerformance[]) {
  if (!records.length) {
    return "아직 기록된 글별 조회수가 없습니다. 크리에이터 어드바이저 › 콘텐츠 › 조회수 순위(주간) 캡처나 복사 글을 계정마다 주면 record_post_stats로 넣습니다.";
  }
  const lines = ["# 글별 성과 (글당 조회수, 기록된 기간 합)", ""];
  for (const a of accounts) {
    const mine = posts.filter((p) => p.account === a.id);
    const periods = records.filter((r) => r.account === a.id);
    if (!mine.length) continue;
    const matched = mine.filter((p) => p.draft).length;
    const range = `${periods[0]!.start} ~ ${periods.at(-1)!.end}`;
    lines.push(`## ${a.name} (${range}, 기록 ${periods.length}번, 글 ${mine.length}편 중 초안과 연결 ${matched}편)`);
    lines.push(`- 수명: ${groupLine(groupPerformance(mine, (p) => lifeName(p.life)))}`);
    lines.push(`- 분야: ${groupLine(groupPerformance(mine, (p) => p.topic ?? "모름").slice(0, 6))}`);
    lines.push(`- 형식: ${groupLine(groupPerformance(mine, (p) => formatName(p.format)))}`);
    const slots = groupPerformance(
      mine.filter((p) => p.slot),
      (p) => `${p.slot}`,
    );
    if (slots.length) lines.push(`- 올린 시간: ${groupLine(slots)}`);
    const sorted = [...mine].sort((x, y) => y.views - x.views);
    const name = (p: PostPerformance) => `${p.title} (${p.views.toLocaleString("ko-KR")}, ${lifeName(p.life)}${p.topic ? ` · ${p.topic}` : ""})`;
    lines.push(`- 상위: ${sorted.slice(0, 5).map(name).join(" / ")}`);
    if (sorted.length > 5) lines.push(`- 하위: ${sorted.slice(-3).map(name).join(" / ")}`);
    lines.push("");
  }
  lines.push(
    "읽는 법: '모름'은 1.4.0 전에 저장한 초안이거나 초안과 맞추지 못한 글입니다. 글 수가 3편 아래인 묶음은 우연일 수 있으니 2~3주 쌓인 뒤 판단합니다. 오래된 글일수록 여러 기간에 잡혀 합이 커지므로, 정보형이 이슈보다 높게 나오는 것이 정상입니다.",
  );
  return lines.join("\n");
}

/** get_writing_rules(planning) 끝에 붙일 짧은 요약. 계정마다 글당 조회수가 높은 수명·분야 (2편 이상인 묶음만) */
export function performancePlanningNote(accounts: BlogAccount[], posts: PostPerformance[]) {
  const lines = accounts.flatMap((a) => {
    const mine = posts.filter((p) => p.account === a.id);
    if (mine.length < 5) return [];
    const lives = groupPerformance(mine, (p) => lifeName(p.life)).filter((g) => g.posts >= 2 && g.label !== "모름");
    const topics = groupPerformance(mine, (p) => p.topic ?? "모름")
      .filter((g) => g.posts >= 2 && g.label !== "모름")
      .slice(0, 3);
    if (!lives.length && !topics.length) return [];
    return [`- ${a.name}: ${[lives.length && `수명 ${groupLine(lives)}`, topics.length && `잘 되는 분야 ${groupLine(topics)}`].filter(Boolean).join(" / ")}`];
  });
  if (!lines.length) return null;
  return [
    "# 계정별 성과 (글별 조회수 기록, 글당 조회수)",
    "",
    ...lines,
    "",
    "같은 조건이면 그 계정에서 글당 조회수가 높은 수명·분야의 키워드를 앞 순위로 넘깁니다. 자세한 건 get_post_performance.",
  ].join("\n");
}
