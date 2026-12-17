/**
 * drafts/ 폴더의 블로그 초안 (MCP save_draft, /blog-draft 스킬이 저장)
 * 파일 이름: YYYY-MM-DD-<키워드>-<플랫폼>[-home][-n].md
 * 날짜는 올릴 날(발행일)이다. 보통 만든 날이고, 행사 전에 미리 쓴 홈판형은 그 뒤 날짜다. -home은 네이버 홈판형.
 * 내용 형식은 docs/prompts/writing.md의 "출력 형식"을 따른다.
 */
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPlatform, type NaverFormat, type Platform } from "./platforms.ts";
import { normalizeKeyword } from "./sources.ts";

export interface DraftSummary {
  file: string;
  /** 발행일 */
  date: string | null;
  keyword: string;
  platform: Platform | null;
  /** 네이버 글 형식. 네이버가 아니면 null */
  format: NaverFormat | null;
  updatedAt: string;
  /** 파일을 만든 시각 = 작성 시각 (update_draft는 같은 파일에 덮어써서 바뀌지 않음). 목록의 작성 순 정렬에 쓴다 */
  createdAt: string;
}

const FILE_NAME = /^(\d{4}-\d{2}-\d{2})-(.+?)-(tistory|blogger|naver)(-home)?(?:-\d+)?\.md$/;

/** 파일 이름에서 발행일·키워드·플랫폼·형식 */
export function draftNameInfo(file: string): Omit<DraftSummary, "file" | "updatedAt" | "createdAt"> {
  const match = FILE_NAME.exec(file);
  const name = match?.[3];
  const platform = isPlatform(name) ? name : null;
  return {
    date: match?.[1] ?? null,
    keyword: match?.[2]?.replace(/-/g, " ") ?? file.replace(/\.md$/, ""),
    platform,
    format: platform === "naver" ? (match?.[4] ? "home" : "search") : null,
  };
}

/** 파일 이름에 쓸 수 없는 문자를 빼고 공백을 하이픈으로 */
export const slugifyKeyword = (value: string) =>
  value
    .trim()
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/\s+/g, "-")
    .slice(0, 60);

/** 새 초안 파일 이름 (번호 붙이기 전, .md 없이). 홈판형은 네이버에만 붙는다 */
export const draftFileBase = (date: string, keyword: string, platform: Platform, format?: NaverFormat) =>
  `${date}-${slugifyKeyword(keyword)}-${platform}${platform === "naver" && format === "home" ? "-home" : ""}`;

/** 미리 쓴 초안을 올릴 날로 둘 수 있는 기간 (행사 1~3일 전 발행이라 넉넉히) */
export const PUBLISH_AHEAD_DAYS = 14;

/** 발행일로 쓸 수 없으면 이유 (지난 날, 너무 먼 날), 괜찮으면 null. 날짜는 YYYY-MM-DD (KST) */
export function publishDateProblem(date: string, today: string) {
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(day(date))) return `발행일은 YYYY-MM-DD로 주세요: ${date}`;
  if (date < today) return `발행일 ${date}은 이미 지났습니다. 오늘(${today}) 이후로 주세요.`;
  if (day(date) - day(today) > PUBLISH_AHEAD_DAYS) return `발행일은 오늘부터 ${PUBLISH_AHEAD_DAYS}일 안으로 주세요: ${date}`;
  return null;
}

/** 최근에 수정한 순 */
export async function listDrafts(dir: string): Promise<DraftSummary[]> {
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith(".md"));
  const drafts = await Promise.all(
    files.map(async (file) => {
      const info = await stat(path.join(dir, file));
      // 만든 시각을 주지 않는 파일 시스템은 0(1970년)을 주므로 마지막 수정 시각으로 대신한다
      const created = info.birthtimeMs > 0 ? info.birthtime : info.mtime;
      return { file, ...draftNameInfo(file), updatedAt: info.mtime.toISOString(), createdAt: created.toISOString() };
    }),
  );
  return drafts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** 폴더 밖 파일을 다루지 못하도록 파일 이름만 받는다 */
const isDraftFileName = (file: string) => path.basename(file) === file && file.endsWith(".md");

export async function readDraftFile(dir: string, file: string): Promise<string | null> {
  if (!isDraftFileName(file)) return null;
  return readFile(path.join(dir, file), "utf-8").catch(() => null);
}

/**
 * 이미 있는 초안을 고친 내용으로 덮어쓴다. 되돌릴 수 있도록 이전 버전을 drafts/.history/에 남긴다.
 * 없는 파일이면 만들지 않고 null을 돌려준다 (새 초안은 저장 기능으로 만든다).
 */
export async function updateDraftFile(dir: string, file: string, content: string) {
  if (!isDraftFileName(file) || (await readDraftFile(dir, file)) === null) return null;
  const historyDir = path.join(dir, ".history");
  await mkdir(historyDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = path.join(historyDir, `${file.replace(/\.md$/, "")}.${stamp}.md`);
  await copyFile(path.join(dir, file), backup);
  await writeFile(path.join(dir, file), content.endsWith("\n") ? content : `${content}\n`);
  return { file, backup };
}

/**
 * 초안 파일과 .history의 이전 버전들을 지운다. 없는 파일이면 null.
 * 이전 버전 이름은 `<이름>.<ISO 시각>.md`라서 "…-naver-2.md"의 것이 "…-naver.md"와 섞이지 않는다.
 * 상태 기록(data/draft-status.json)은 removeDraftStatus로 따로 지운다
 */
export async function deleteDraftFile(dir: string, file: string) {
  if (!isDraftFileName(file) || (await readDraftFile(dir, file)) === null) return null;
  const historyDir = path.join(dir, ".history");
  const base = file.replace(/\.md$/, "");
  const backups = (await readdir(historyDir).catch(() => [] as string[])).filter(
    (f) => f.startsWith(`${base}.`) && /^\d{4}-\d{2}-\d{2}T[\d-]+Z\.md$/.test(f.slice(base.length + 1)),
  );
  await rm(path.join(dir, file));
  await Promise.all(backups.map((f) => rm(path.join(historyDir, f), { force: true })));
  return { file, backups: backups.length };
}

/** 같은 키워드(공백·구두점 무시)로 쓴 초안 */
export function draftsForKeyword(drafts: DraftSummary[], keyword: string) {
  const key = normalizeKeyword(keyword);
  return drafts.filter((d) => normalizeKeyword(d.keyword) === key);
}

/** 키워드(정규화) → 그 키워드로 쓴 초안들. 키워드 기록에 "초안 있음"을 표시할 때 쓴다 */
export function indexDraftsByKeyword(drafts: DraftSummary[]) {
  const index = new Map<string, DraftSummary[]>();
  for (const d of drafts) {
    const key = normalizeKeyword(d.keyword);
    index.set(key, [...(index.get(key) ?? []), d]);
  }
  return index;
}

/** 본문의 첫 문장 (새 글이 이전 글과 같은 시작을 하지 않도록 비교하는 용도) */
export function draftOpening(body: string | null, maxLength = 80) {
  if (!body) return null;
  const text = body
    .replace(MARKER_PATTERN, " ")
    // 소제목은 도입 문장이 아니므로 뺀다 (HTML 제목 태그, 네이버 ■ 줄, 마크다운 #)
    .replace(/<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/gi, " ")
    .replace(/^\s*(?:■|#).*$/gm, " ")
    // 문단 경계는 공백으로, 인라인 태그(<strong> 등)는 그냥 지워 "출생연도 에" 같은 빈칸이 생기지 않게 한다
    .replace(/<\/(?:p|div|li|td|th|blockquote)>|<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/^[★>\-\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentence = /^.+?[.!?。]|^.+$/.exec(text)?.[0] ?? "";
  return sentence.length > maxLength ? `${sentence.slice(0, maxLength)}…` : sentence || null;
}

export type DraftMarkerType = "image" | "write" | "check";

/** 초안 속 사람이 채울 자리: [이미지: …], [직접 작성: …], [확인 필요: …] */
export interface DraftMarker {
  type: DraftMarkerType;
  text: string;
}

export interface ParsedDraft {
  titles: { text: string; recommended: boolean }[];
  meta: string | null;
  tags: string[];
  /** 본문 코드 블록 내용 */
  body: string | null;
  /** 본문 코드 블록 언어 (html, text 등) */
  bodyLang: string | null;
  threads: string[];
  markers: DraftMarker[];
  /** 제목 후보·태그 등으로 분류하지 못한 나머지 섹션 */
  others: { heading: string; content: string }[];
}

export const MARKER_PATTERN = /\[(이미지|직접 작성|확인 필요):\s*([^\]]+)\]/g;
const MARKER_TYPES: Record<string, DraftMarkerType> = { 이미지: "image", "직접 작성": "write", "확인 필요": "check" };

/** ## 제목으로 섹션을 나눈다. 코드 블록 안의 ##은 무시한다 */
function splitSections(markdown: string) {
  const sections: { heading: string; lines: string[] }[] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const heading = !inFence && /^##\s+(.+)/.exec(line);
    if (heading) sections.push({ heading: heading[1]!.trim(), lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  return sections.map((s) => ({ heading: s.heading, content: s.lines.join("\n").trim() }));
}

function codeBlocks(content: string) {
  return [...content.matchAll(/```(\w*)[^\n]*\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1] || null, code: m[2]!.trimEnd() }));
}

/** 목록 기호·번호·굵게 표시를 걷어낸 줄 */
const listItems = (content: string) =>
  content
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean);

/** 제목 끝에 화살표·줄표로 붙인 추천 표시 (제목 <- 추천, 제목 ← 추천!, 제목 — 추천) */
const ARROW_RECOMMENDED = /\s*(?:<-+|<=+|←|⬅|⇐|-+|—|–)\s*추천\s*[!！.]?\s*$/;

export function parseDraft(markdown: string): ParsedDraft {
  // /blog-draft 스킬이 맨 위에 접어 둔 브리프는 제외
  const sections = splitSections(markdown.replace(/<details>[\s\S]*?<\/details>/g, ""));
  const used = new Set<number>();
  const find = (...keys: string[]) => {
    const index = sections.findIndex((s, i) => !used.has(i) && keys.some((k) => s.heading.includes(k)));
    if (index < 0) return null;
    used.add(index);
    return sections[index]!.content;
  };

  const titleSection = find("제목");
  const metaSection = find("메타", "검색 설명");
  const tagSection = find("태그", "라벨");
  const bodySection = find("본문");
  const threadSection = find("스레드");

  const titles = listItems(titleSection ?? "").map((line) => {
    // 추천 표시: ⭐·★, (추천)·[추천], 앞의 "추천:", 끝의 "<- 추천"·"← 추천"·"- 추천". 제목 속 낱말 "추천"(도시락통 추천)은 표시가 아니다
    // 끝의 글자 수 표시 (34자)는 먼저 걷는다 (제목 - 추천 (32자)처럼 추천 표시 뒤에 붙기도 한다)
    const bare = line.replace(/\s*[(（]\s*\d+\s*자\s*[)）]\s*$/, "");
    const recommended = /[⭐★]|[(（[]\s*추천|^\s*추천\s*[:：]/.test(bare) || ARROW_RECOMMENDED.test(bare);
    const text = bare
      .replace(ARROW_RECOMMENDED, "")
      .replace(/[(（[]\s*(?:추천|⭐|★)[^)）\]]*[)）\]]/g, " ")
      .replace(/[⭐★]/g, " ")
      .replace(/^\s*추천\s*[:：]\s*/, "")
      .replace(/\s{2,}/g, " ")
      .trim()
      // 제목 전체를 감싼 따옴표만 벗긴다 ("나는 언제 받지?" 국민연금… 같은 제목은 그대로)
      .replace(/^["“]([^"“”]*)["”]$/, "$1");
    return { text, recommended };
  });

  const metaCode = codeBlocks(metaSection ?? "")[0]?.code;
  const meta = (metaCode ?? metaSection ?? "").replace(/^>\s*/gm, "").trim() || null;

  const tagSource = codeBlocks(tagSection ?? "")[0]?.code ?? tagSection ?? "";
  const tags = [
    ...new Set(
      tagSource
        // 쉼표·줄바꿈 구분, 또는 "#태그1 #태그2"처럼 공백 + # 구분
        .split(/[,\n]|\s+(?=#)/)
        // 태그는 붙여 쓴다. 네이버는 띄어쓰기에서 태그가 끊겨 "#국민연금 수령나이"가 "국민연금"만 남는다
        .map((t) => t.replace(/^\s*(?:[-*]\s+)?#?/, "").replace(/\*\*/g, "").replace(/\s+/g, ""))
        .filter(Boolean),
    ),
  ];

  const bodyBlock = codeBlocks(bodySection ?? "")[0];
  const body = bodyBlock?.code ?? null;
  const threads = codeBlocks(threadSection ?? "").map((b) => b.code);

  const markers = [...(body ?? markdown).matchAll(MARKER_PATTERN)].map((m) => ({
    type: MARKER_TYPES[m[1]!]!,
    text: m[2]!.trim(),
  }));

  return {
    titles,
    meta,
    tags,
    body,
    bodyLang: bodyBlock?.lang ?? null,
    threads,
    markers,
    others: sections.filter((_, i) => !used.has(i)),
  };
}
