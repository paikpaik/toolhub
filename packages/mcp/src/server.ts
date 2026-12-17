/**
 * toolhub MCP 서버 (stdio). Claude 데스크톱 앱·Claude Code에서 키워드 데이터와 글쓰기 규칙을 직접 쓰게 한다.
 *
 * 주의: stdio 전송은 stdout을 프로토콜 통신에 쓰므로 console.log를 쓰면 안 된다. 로그는 console.error로.
 *
 *   node --env-file-if-exists=<저장소>/apps/web/.env.local <저장소>/packages/mcp/src/server.ts
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ALL_SOURCES,
  analyzeKeywords,
  buildWritingBrief,
  cleanKeywordList,
  formatBatchTable,
  indexDraftsByKeyword,
  MAX_BATCH_KEYWORDS,
  normalizeKeyword,
  discoverKeywords,
  formatDiscoverTable,
  MAX_TOPICS,
  parseTopics,
  saveRecentTopic,
  collectKeywords,
  enrichDayWithStats,
  fetchKeywordInsight,
  computeSaturation,
  fetchDailyTrends,
  findPivots,
  formatPivotTable,
  hasOpenPivot,
  formatSaturation,
  formatSurge,
  needsPivot,
  summarizeSurge,
  draftOpening,
  DRAFT_STATUS_LABELS,
  draftEditBlocked,
  draftPlatform,
  draftFormat,
  draftFileBase,
  publishDateProblem,
  lengthFeedback,
  imageCountFeedback,
  titleFeedback,
  RECENT_TITLE_COUNT,
  effectiveStatus,
  readDraftStatuses,
  draftsForKeyword,
  fetchShoppingTrend,
  formatPlanningBriefing,
  formatSearchCount,
  hubConfigFromEnv,
  kstNow,
  listDrafts,
  parseDraft,
  PLATFORM_LABELS,
  PLATFORMS,
  rankByRelevance,
  readDay,
  readDraftFile,
  recordKeywords,
  updateDraftFile,
  researchKeyword,
  searchAdConfigFromEnv,
  searchPlaces,
  SHOPPING_CATEGORIES,
  SOURCE_LABELS,
  STRUCTURE_NAMES,
  STRUCTURES,
  summarizeTrend,
  WRITING_TYPE_LABELS,
  WRITING_TYPES,
  CONNECT_MODES,
  NAVER_FORMATS,
  NAVER_FORMAT_LABELS,
  BLOG_TOPICS,
  readAccounts,
  findAccount,
  accountName,
  accountsPlanningNote,
  formatAccounts,
  isConnectBody,
  accountOverlapFeedback,
  matchesAccount,
  setDraftStatus,
  assignAccountKeywords,
  checkAgainstPlan,
  emptyPlan,
  formatPlan,
  KEYWORD_LIVES,
  seasonSeedsFor,
  findSeasonKeywords,
  readSeasonCache,
  writeSeasonCache,
  formatSeasonTable,
  matchDraft,
  upsertRecord,
  readPostStats,
  writePostStats,
  collectPosts,
  formatPerformance,
  performancePlanningNote,
  type DraftInfo,
  readAccountPlan,
  writeAccountPlan,
  type Platform,
  type ShoppingCategory,
  type WritingType,
} from "@toolhub/collector";
import { VIEWS } from "@toolhub/tasks";
import { z } from "zod";
import { registerInstaTools } from "./insta-tools.ts";
import { registerTaskTools } from "./tasks-tools.ts";
import { mainCommit, openWeb, stopWeb, WEB_LOG_FILE, WEB_URL, type CommitInfo } from "./web.ts";

/** 도구 호출이 클라이언트 제한 시간(보통 60초)에 걸리지 않도록, 이 시간이 지나면 먼저 응답한다 */
const TOOL_SOFT_TIMEOUT_MS = 45_000;

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DATA_DIR = process.env.TOOLHUB_DATA_DIR ?? path.join(ROOT, "data");
const DRAFTS_DIR = path.join(ROOT, "drafts");
const PROMPTS_DIR = path.join(ROOT, "docs/prompts");

const platformSchema = z.enum(PLATFORMS).describe("발행 플랫폼: tistory(티스토리), blogger(Blogger), naver(네이버)");
const typeSchema = z
  .enum(WRITING_TYPES)
  .describe(
    "글 유형: info(정보 - 제도·방법·비교), review(리뷰 - 상품·서비스 사용기), place(장소 - 맛집·여행지 방문기), connect(쇼핑 커넥트 - 제휴 링크를 넣는 상품 글)",
  );

const structureSchema = z
  .enum(STRUCTURES)
  .optional()
  .describe(
    `글 구성 변형. 보통은 생략해 무작위로 고르게 둔다 (글마다 구조가 같아지지 않도록). 사용자가 원할 때만 지정. ${Object.entries(STRUCTURE_NAMES)
      .map(([type, names]) => `${type}: ${Object.entries(names).map(([k, v]) => `${k}=${v}`).join(", ")}`)
      .join(" / ")}`,
  );

const formatSchema = z
  .enum(NAVER_FORMATS)
  .optional()
  .describe(
    "네이버 글 형식 (platform=naver만): search(검색형 - 검색해서 들어온 사람의 질문에 답함, 기본) | home(홈판형 - 생활과 맞닿은 일에 숫자·비교로 판단을 내려 줌). 글감 추천 표의 '형식'대로",
  );

const briefSources = () => ({ searchAd: searchAdConfigFromEnv(), hub: hubConfigFromEnv() });
const HUB_MISSING = "NAVER API HUB 키가 없습니다. apps/web/.env.local에 NAVER_API_HUB_CLIENT_ID, NAVER_API_HUB_CLIENT_SECRET을 설정하세요.";
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()
  .describe("YYYY-MM-DD (KST). 생략하면 오늘");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
const failure = (e: unknown) => ({
  content: [{ type: "text" as const, text: `오류: ${e instanceof Error ? e.message : String(e)}` }],
  isError: true,
});

/** 프롬프트 파일을 읽는다. 사람에게 남긴 설정 안내 주석(<!-- -->)은 빼고 돌려준다 */
const readPrompt = async (file: string) =>
  (await readFile(path.join(PROMPTS_DIR, file), "utf-8")).replace(/<!--[\s\S]*?-->\s*/g, "");

/** 초안 작성에 필요한 규칙 전체 (프로젝트 지침 + 작성 공통 + 유형 + 플랫폼) */
async function writingRules(platform: Platform, type: WritingType) {
  const files = ["project-instructions.md", "writing.md", `types/${type}.md`, `platforms/${platform}.md`];
  return (await Promise.all(files.map(readPrompt))).join("\n\n---\n\n");
}

async function planningRules() {
  return (await Promise.all(["project-instructions.md", "planning.md"].map(readPrompt))).join("\n\n---\n\n");
}

const readVersion = async () => JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf-8")).version as string;
/** 이 MCP 서버가 시작될 때의 버전·커밋. Claude 앱은 앱을 다시 켤 때만 서버를 새로 띄우므로, 지금 저장소와 다르면 옛 코드로 돌고 있다 */
const STARTED = { version: await readVersion(), commit: await mainCommit().catch(() => null), at: new Date() };

const server = new McpServer(
  // title: 커넥터 이름을 서버 정보로 보여 주는 클라이언트라면 버전·커밋이 바로 보이게 (Claude 앱이 보여 주는지는 앱에 달림)
  { name: "toolhub", title: `toolhub v${STARTED.version}${STARTED.commit ? ` · ${STARTED.commit.short}` : ""}`, version: STARTED.version },
  {
    instructions: [
      "toolhub는 블로그 글감을 찾기 위한 한국어 키워드 도구다.",
      "글감 고르기: 지금 뜨는 이슈와 오래 검색되는 시즌·상시 정보형을 섞는다 (네이버 계정당 이슈는 몫의 40%까지, 같은 사건은 하루 1편). 반짝 이슈도 그 몫 안에서는 제외하지 않는다. get_daily_keywords(또는 get_live_keywords)로 키워드를 보고, get_writing_rules(task=planning)의 규칙으로 사용자가 말한 편수만큼(말하지 않으면 5개) 고른다. 후보는 analyze_keywords(여러 개)·research_keyword(하나)로 최근 7일(급상승)·포화도를 확인한다. 네이버 글감은 키워드마다 형식(홈판형·검색형)과 발행일을 정한다 (planning 규칙의 '형식과 발행일').",
      "연관어로 돌리기: 글이 적은 블로그는 대표 키워드(블로그 문서 수 수만~수십만, 포화도 보통·높음)로는 상위 노출이 어렵다. 포화도가 보통·높음이면 그 키워드로 바로 쓰지 말고 find_pivot_keywords로 검색량은 적당하고 경쟁 글이 적은 연관어를 골라 그 연관어를 메인 키워드로 쓴다. 광고 경쟁도(낮음·중간·높음)는 검색광고 입찰 경쟁이라 블로그 경쟁 판단에 쓰지 않는다.",
      "시즌 달력: 네이버 글감의 정보형 몫(이슈 40% 밖)은 get_season_keywords로 1~3달 뒤 시즌 키워드를 먼저 보고 life=season으로 채운다. 모자라면 계정 분야로 discover_keywords를 부른다.",
      "글별 성과: 사용자가 크리에이터 어드바이저 조회수 순위(콘텐츠 › 조회수 순위) 캡처나 복사 글을 주면 계정마다 record_post_stats로 제목·조회수를 빠짐없이 넣는다 (계정을 모르면 list_accounts로 보여 주고 묻는다). 어떤 글이 잘 되는지 물으면 get_post_performance. 기록이 있으면 get_writing_rules(planning) 끝에 계정별 성과가 붙으니 그 계정에서 잘 되는 수명·분야를 앞 순위로 둔다.",
      "주제로 글감 찾기: 사용자가 분야·주제(캠핑, 연말정산 등)로 쓸 글감을 찾으면 discover_keywords로 꾸준히 검색되는 정보형 키워드를 찾고, 추천 키워드 중 하나를 골라 research_keyword로 확인한다.",
      "키워드 목록·화면 캡처: 사용자가 네이버 크리에이터 어드바이저(검색 유입 트렌드·메인 유입 트렌드·주제별 트렌드) 같은 캡처나 키워드 목록을 주면, 보이는 키워드를 모두 뽑아 analyze_keywords 한 번으로 분석하고 (크롬 확장이 복사한 '[크리에이터 어드바이저 트렌드 …]' 글이면 카드별 키워드를 50개씩 나눠 넣는다. 뒤의 (new)·(▲3)은 변동 표시로, new·▲를 우선한다) get_writing_rules(task=planning)의 기준으로 추천한다. 최근 7일이 급상승·상승인 키워드를 우선하고, 포화도가 보통·높음인 키워드는 find_pivot_keywords로 연관어를 찾아 함께 제안한다.",
      "초안 쓰기: 먼저 list_drafts(keyword)로 같은 키워드의 초안이 있는지 확인해 있으면 사용자에게 알린다. get_writing_rules(task=writing, platform, type)로 규칙을 읽고, get_writing_brief로 브리프를 받는다. 브리프에 '경쟁 판단'과 '추천 타깃 키워드'가 있으면 그중 하나(검색 의도가 글로 답하기 좋은 것)를 골라 사용자에게 알리고, 그 키워드로 get_writing_brief를 다시 받아 그 키워드를 메인 키워드로 쓴다 (save_draft의 keyword도 그 키워드). 그다음 규칙대로 웹 검색으로 사실을 확인하며 쓴다. 이때 list_drafts가 보여 준 최근 초안들의 제목·도입 문장과 같은 패턴을 피한다. 사용자가 원하면 save_draft로 저장하고 open_web(page=drafts)으로 보여준다. save_draft·update_draft 결과에 본문 글자 수·이미지 자리 개수·제목 점검이 나오며, 목표보다 짧거나 이미지 개수·제목 점검에 걸리면 안내대로 고쳐 update_draft로 다시 저장한다.",
      "계정별 초안: toolhub 계정 탭에 네이버 블로그 계정이 등록돼 있으면 get_writing_rules(task=planning) 끝에 계정과 분야가 나온다. 그때 네이버 글감은 직접 나누지 말고 assign_account_keywords로 계정에 나눈다 (계정당 편수를 코드가 지킴). 그 표대로 쓰고 save_draft에 account·topic·format·date를 넣는다 (네이버는 account가 없으면 저장이 거절됨). 계정이 없으면 지금처럼 쓴다. 계정이 몇 개인지·어떤 계정이 있는지 물으면 list_accounts로 답한다 (초안 기록으로 짐작하면 아직 글을 쓰지 않은 계정이 빠진다).",
      "네이버 형식과 발행일: 네이버 초안은 글감 추천에서 정한 형식을 get_writing_brief와 save_draft의 format에 같은 값으로 넘긴다 (home=홈판형, 생략=검색형). 발행일이 오늘이 아니면(행사 1~3일 전 등) save_draft의 date에 그 날을 넣는다. 초안 파일 날짜가 발행일이 되어 그날 초안 목록에 함께 보인다.",
      "초안 고치기: read_draft로 읽고 고친 뒤 update_draft로 같은 파일에 저장한다 (이전 버전은 자동 보관). 새 초안은 save_draft로 만든다. 발행됨 초안은 고치지 않는다 (정책, update_draft가 거부함): list_drafts의 상태가 발행됨이면 고치려고 읽지도 않는다 (인스타 재가공처럼 읽기만 하는 건 괜찮다).",
      "글 유형: 상품·서비스 사용기는 review, 맛집·여행지·시설 방문기는 place, 쇼핑 커넥트 제휴 링크를 넣는 상품 글은 connect, 그 밖에는 info. 리뷰 상품의 쇼핑 트렌드는 get_shopping_trend, 장소 정보는 search_places로 확인한다.",
      "쇼핑 커넥트: 사용자가 '[쇼핑 커넥트 요청]'(크롬 확장이 만든 요청문)이나 쇼핑 커넥트 링크와 함께 상품 글을 요청하면 platform=naver, type=connect로 쓴다. get_writing_brief에 요청문의 링크·글 방식·상품 정보·경험 메모를 link·mode·product·experience로 그대로 넘긴다. 메인 키워드는 요청문에 있으면 그것, 없으면 상품명에서 검색될 말(브랜드+제품군+후기·추천 등)을 정한다. 요청문의 '계정:'을 save_draft의 account에 넣는다 (계정이 등록돼 있는데 요청문에 없으면 list_accounts로 계정을 보여 주고 사용자에게 묻는다. 쇼핑 커넥트 글은 계정 계획 몫에 세지 않는다). 경험 메모에 없는 사용 경험은 지어내지 않는다.",
      "버전: 사용자가 toolhub 버전·최신인지·업데이트가 적용됐는지 물으면 get_version을 부른다.",
      "사용자가 플랫폼을 말하지 않으면 티스토리(tistory)로 쓴다 (쇼핑 커넥트는 네이버).",
      "인스타그램: 릴스 대본·캡션·카드뉴스·스토리·댓글/답글·블로그 글을 인스타 게시물로 바꾸기는 먼저 get_insta_rules(task)로 규칙과 계정 말투를 읽고 쓴다. 릴스 대본은 훅 후보 3개와 대본을 check_reel_script로, 캡션은 check_caption으로 점검해 고친 뒤 보여 준다. 게시·댓글·DM은 사람이 직접 한다 (자동으로 올리지 않음).",
      "일정 관리: 할 일·일정·스케줄 이야기는 list_tasks / add_task / update_task / complete_task를 쓴다. 사용자가 한 말을 add_task의 text에 그대로 넣으면 날짜·시간·태그·프로젝트를 해석한다. 블로그 글감을 일정으로 잡아 달라고 하면 add_task에 link로 키워드 분석·초안 주소를 함께 넣는다.",
    ].join("\n"),
  },
);

server.registerTool(
  "get_live_keywords",
  {
    title: "실시간 키워드 조회",
    description:
      "Google Trends·네이트·signal.bz의 지금 실시간 키워드 순위를 조회한다. 조회한 키워드는 오늘 기록(get_daily_keywords)에도 추가된다.",
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async () => {
    try {
      const live = await collectKeywords();
      const recorded = await recordKeywords(live, DATA_DIR);
      const sections = ALL_SOURCES.map((source) => {
        const error = live.errors[source];
        const items = live.items.filter((i) => i.source === source);
        const body = error
          ? `조회 실패: ${error}`
          : items
              .map((i) =>
                [
                  `${i.rank}. ${i.keyword}`,
                  i.traffic ? `(구글 검색량 ${i.traffic.toLocaleString("ko-KR")}+)` : "",
                  i.related && i.related !== i.keyword ? `— ${i.related}` : "",
                ]
                  .filter(Boolean)
                  .join(" "),
              )
              .join("\n");
        return `## ${SOURCE_LABELS[source]}\n${body}`;
      });
      return text(
        `${live.collectedAt.slice(0, 16).replace("T", " ")} 조회 · 새 키워드 ${recorded.added.length}개를 오늘 기록에 추가 (누적 ${recorded.total}개)\n\n${sections.join("\n\n")}`,
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "get_daily_keywords",
  {
    title: "날짜별 키워드 기록 조회",
    description:
      "그날 한 번이라도 뜬 키워드를 네이버 월간 검색량·경쟁도와 함께 [글감 브리핑] 형식의 표로 돌려준다. 글감을 고를 때 쓴다. 검색량을 아직 모르는 키워드는 이때 조회한다(키워드가 많으면 수십 초 걸릴 수 있음).",
    inputSchema: {
      date: dateSchema,
      sort: z.enum(["search", "recent"]).default("search").describe("search: 월간 검색량 많은 순, recent: 최근에 처음 본 순"),
      limit: z.number().int().min(1).max(200).default(30).describe("돌려줄 키워드 수"),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ date = kstNow().date, sort, limit }) => {
    try {
      const searchAd = searchAdConfigFromEnv();
      const enriched = searchAd ? await enrichDayWithStats(DATA_DIR, date, searchAd) : null;
      const day = await readDay(DATA_DIR, date);
      if (!day?.keywords.length) {
        return text(`${date} 기록이 없습니다. 오늘이라면 get_live_keywords를 먼저 호출하면 기록이 쌓입니다.`);
      }
      const notes = [
        !searchAd && "네이버 검색광고 키가 없어 검색량은 표시되지 않습니다.",
        enriched?.error && `검색량 조회 실패: ${enriched.error}`,
        enriched && enriched.remaining > 0 && `검색량을 아직 조회하지 않은 키워드가 ${enriched.remaining}개 남았습니다. 다시 호출하면 이어서 조회합니다.`,
      ].filter(Boolean);
      const briefing = formatPlanningBriefing(date, day.keywords, { sort, limit });
      const summary = `전체 ${day.keywords.length}개 중 ${Math.min(limit, day.keywords.length)}개`;
      return text([summary, ...notes, "", briefing].join("\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "analyze_keyword",
  {
    title: "키워드 분석",
    description:
      "키워드 하나의 네이버 월간 검색량(PC/모바일)·경쟁도·월평균 클릭과 연관 키워드를 조회한다. 띄어쓰기가 있는 롱테일 키워드는 각 단어의 연관 키워드도 함께 조회해 관련 높은 순으로 정렬한다.",
    inputSchema: {
      keyword: z.string().min(1).describe("분석할 키워드"),
      limit: z.number().int().min(1).max(100).default(30).describe("돌려줄 연관 키워드 수"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keyword, limit }) => {
    const searchAd = searchAdConfigFromEnv();
    if (!searchAd) return failure("네이버 검색광고 키가 없습니다. apps/web/.env.local을 설정하세요.");
    try {
      const { self, related, tokens } = await fetchKeywordInsight(searchAd, keyword);
      const head = self
        ? `월간 검색량 ${formatSearchCount(self.totalSearches)} (PC ${formatSearchCount(self.pcSearches)} / 모바일 ${formatSearchCount(self.mobileSearches)}) · 경쟁도 ${self.competition} · 월평균 클릭 ${self.monthlyClicks.toLocaleString("ko-KR")}`
        : "검색광고에 이 키워드의 데이터가 없습니다.";
      const rows = rankByRelevance(related, tokens)
        .slice(0, limit)
        .map((r) => `| ${r.keyword} | ${formatSearchCount(r.totalSearches)} | ${formatSearchCount(r.pcSearches)} | ${formatSearchCount(r.mobileSearches)} | ${r.competition} |`);
      return text(
        [
          `# ${keyword}`,
          head,
          "",
          `연관 키워드 (관련 높은 순, 전체 ${related.length}개 중 ${rows.length}개)`,
          "| 키워드 | 월간 검색량 | PC | 모바일 | 경쟁도 |",
          "|---|---|---|---|---|",
          ...rows,
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "get_writing_rules",
  {
    title: "글쓰기 규칙 조회",
    description:
      "블로그 글감 선정(planning) 또는 초안 작성(writing) 규칙을 돌려준다. 글감을 고르거나 초안을 쓰기 전에 반드시 먼저 호출해 규칙을 따른다. writing은 platform과 type이 필요하다.",
    inputSchema: {
      task: z.enum(["planning", "writing"]).describe("planning: 글감 선정, writing: 초안 작성"),
      platform: platformSchema.optional(),
      type: typeSchema.optional(),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ task, platform = "tistory", type = "info" }) => {
    try {
      if (task === "writing") return text(await writingRules(platform, type));
      const accounts = await readAccounts(DATA_DIR);
      const note = accountsPlanningNote(accounts);
      const performance = accounts.length ? performancePlanningNote(accounts, await loadPostPerformance()) : null;
      return text([await planningRules(), ...(note ? [note] : []), ...(performance ? [performance] : [])].join("\n\n---\n\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "get_writing_brief",
  {
    title: "글쓰기 브리프 조회",
    description:
      "키워드·플랫폼·유형으로 [글쓰기 브리프]를 만든다. 검색량·광고 경쟁도·연관 키워드에 더해, 키가 있으면 검색 추이·최근 7일 검색·블로그 문서 수(포화도)·실제 질문(지식iN)·상위 블로그 글·카페 글(리뷰·장소)·장소 정보(장소)가 들어간다. 대표 키워드 경쟁이 세면(포화도 보통·높음) '경쟁 판단'과 '추천 타깃 키워드'(연관어로 돌리기)가 붙으니, 그중 하나로 브리프를 다시 받아 쓴다. 초안 작성의 입력으로 쓴다.",
    inputSchema: {
      keyword: z.string().min(1).describe("글을 쓸 키워드"),
      platform: platformSchema.default("tistory"),
      type: typeSchema.default("info"),
      structure: structureSchema,
      format: formatSchema,
      note: z.string().optional().describe("글 각도, 직접 경험 메모 등 참고 사항"),
      link: z.string().optional().describe("type=connect: 브랜드커넥트에서 복사한 쇼핑 커넥트 링크 (요청문의 링크 그대로)"),
      mode: z
        .enum(CONNECT_MODES)
        .optional()
        .describe("type=connect: guide(구매 가이드) | experience(실제 경험, 경험 메모가 있을 때만). 요청문의 '글 방식'"),
      product: z.string().optional().describe("type=connect: 요청문의 상품 정보 전체 (상품명·가격·수수료·평점·상세 정보). 줄이지 말고 그대로"),
      experience: z.string().optional().describe("type=connect: 요청문의 경험 메모 그대로 (없으면 생략)"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keyword, platform, type, structure, format, note, link, mode, product, experience }) => {
    try {
      const connect = { link, mode, product, experience };
      return text(await buildWritingBrief(briefSources(), keyword, platform, { type, structure, connect, format, note }));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "analyze_keywords",
  {
    title: "키워드 묶음 분석",
    description:
      "키워드 여러 개(최대 50개)의 네이버 월간 검색량·광고 경쟁도·검색 추이·최근 7일 검색(급상승 여부)·블로그 문서 수·포화도와 초안 작성 여부를 한 번에 조회해, 포화도 '기회' → 보통 → 높음 순의 표로 돌려준다. 사용자가 붙여넣은 네이버 크리에이터 어드바이저(검색 유입·메인 유입·주제별 트렌드) 같은 화면 캡처나 키워드 목록에서 쓸 만한 글감을 고를 때 쓴다. 포화도 보통·높음인 키워드는 find_pivot_keywords로 연관어를 찾는다. 캡처 속 키워드를 그대로 뽑아 넣으면 순위 번호·변동 표시·중복은 알아서 정리한다.",
    inputSchema: {
      keywords: z.array(z.string()).min(1).max(200).describe("분석할 키워드 목록. 50개를 넘으면 앞의 50개만 분석"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keywords: input }) => {
    const keywords = cleanKeywordList(input);
    if (!keywords.length) return failure("분석할 키워드가 없습니다.");
    const sources = briefSources();
    if (!sources.searchAd && !sources.hub) return failure("네이버 검색광고·API HUB 키가 모두 없습니다. apps/web/.env.local을 설정하세요.");
    try {
      const index = indexDraftsByKeyword(await listDrafts(DRAFTS_DIR));
      const { rows, error } = await analyzeKeywords(sources, keywords, (k) =>
        (index.get(normalizeKeyword(k)) ?? []).map((d) => d.file),
      );
      const notes = [
        keywords.length === MAX_BATCH_KEYWORDS && `한 번에 ${MAX_BATCH_KEYWORDS}개까지라 앞의 ${MAX_BATCH_KEYWORDS}개만 분석했습니다. 나머지는 다시 호출하세요.`,
        !sources.searchAd && "네이버 검색광고 키가 없어 검색량·광고 경쟁도·포화도는 표시되지 않습니다.",
        !sources.hub && HUB_MISSING,
        error && `검색량 조회 실패: ${error}`,
      ].filter(Boolean);
      return text([...notes, ...(notes.length ? [""] : []), formatBatchTable(rows)].join("\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "discover_keywords",
  {
    title: "주제로 키워드 찾기",
    description:
      "주제(캠핑, 연말정산 등 최대 3개)의 네이버 연관 키워드 중 주제가 들어가고 월 300~5만 회 검색되는 키워드를 골라, 검색 추이·최근 7일·블로그 문서 수·포화도를 조회해 추천(포화도 기회 + 하락세가 아니거나 최근 7일 상승) 순의 표로 돌려준다. 실시간 이슈가 모자랄 때 주제 안에서 쓸 글감을 찾는 데 쓴다. 웹의 키워드 찾기 화면과 같은 결과이며 최근 주제에 남는다.",
    inputSchema: {
      topics: z.array(z.string()).min(1).max(10).describe(`찾을 주제. ${MAX_TOPICS}개를 넘으면 앞의 ${MAX_TOPICS}개만`),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ topics: input }) => {
    const topics = parseTopics(input);
    if (!topics.length) return failure("찾을 주제가 없습니다.");
    const { searchAd, hub } = briefSources();
    if (!searchAd) return failure("네이버 검색광고 키가 없습니다. apps/web/.env.local을 설정하세요.");
    try {
      const index = indexDraftsByKeyword(await listDrafts(DRAFTS_DIR));
      const result = await discoverKeywords({ searchAd, hub }, topics, kstNow().date, (k) => (index.get(normalizeKeyword(k)) ?? []).map((d) => d.file));
      await saveRecentTopic(DATA_DIR, topics.join(", ")).catch(() => {});
      const notes = [!hub && `${HUB_MISSING} 그래서 검색 추이·포화도·추천은 비어 있습니다.`].filter(Boolean);
      return text([...notes, ...(notes.length ? [""] : []), formatDiscoverTable(result)].join("\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "find_pivot_keywords",
  {
    title: "연관어로 돌리기",
    description:
      "대표 키워드가 경쟁이 셀 때(블로그 문서 수만~수십만, 포화도 보통·높음) 그 키워드를 품은 연관 키워드 중 월 300~3만 회 검색되면서 경쟁 글(블로그 문서 수)이 적은 키워드를 찾아, 검색량 대비 경쟁 글이 적은 순(최근 7일 급상승이면 가산)으로 돌려준다. 예: 절임배추(월 87,100·문서 62만) → 절임배추 20kg 몇포기(월 11,780·문서 5,280). 글이 적은 블로그가 상위에 오를 타깃 키워드를 고를 때 쓴다.",
    inputSchema: { keyword: z.string().min(1).describe("경쟁이 센 대표 키워드") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keyword }) => {
    const { searchAd, hub } = briefSources();
    if (!searchAd) return failure("네이버 검색광고 키가 없습니다. apps/web/.env.local을 설정하세요.");
    try {
      const [insight, blog] = await Promise.all([
        fetchKeywordInsight(searchAd, keyword).catch(() => null),
        hub ? researchKeyword(hub, keyword).then((r) => r.blog?.total ?? null).catch(() => null) : null,
      ]);
      const pivots = await findPivots({ searchAd, hub }, keyword, { related: insight?.related });
      const saturation = computeSaturation(insight?.self?.totalSearches, blog);
      const lines = [
        `# ${keyword} → 연관어로 돌리기`,
        `- 대표 키워드: 월 ${formatSearchCount(insight?.self?.totalSearches)}회 · 블로그 문서 ${blog === null ? "-" : blog.toLocaleString("ko-KR")}개 · 포화도 ${formatSaturation(saturation)}`,
        ...(hub ? [] : [HUB_MISSING, "그래서 문서 수·최근 7일을 몰라 검색량 순으로만 보여줍니다."]),
        "",
        pivots.length
          ? formatPivotTable(pivots)
          : "조건(대표 키워드를 품고 월 300~3만 회)에 맞는 연관어가 없습니다. 제목을 구체적인 상황·대상으로 좁혀 쓰세요.",
        ...(pivots.length
          ? [
              "",
              hasOpenPivot(pivots)
                ? "포화도 기회인 키워드 중 하나를 골라 get_writing_brief를 받아 메인 키워드로 씁니다. 상품·지역 이름이 든 키워드는 글로 답할 수 있는지(정보형인지) 함께 봅니다."
                : "연관어도 모두 경쟁이 셉니다(포화도 기회 없음). 사용자에게 알리고, 쓴다면 경쟁 글이 가장 적은 키워드로 제목을 구체적인 상황·대상으로 좁힙니다.",
            ]
          : []),
      ];
      return text(lines.join("\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "research_keyword",
  {
    title: "키워드 조사",
    description:
      "키워드의 24개월 네이버 검색 추이(시즌·급등 이력·상승세 등 해석 포함), 최근 7일 검색 변화(급상승 여부), 블로그 문서 수와 포화도(문서 수 ÷ 월간 검색량, 문서 2만·10만 개 이상이면 단계를 올림), 지식iN 질문, 상위 블로그 글, 최신 뉴스, 카페 글을 한 번에 조사한다. 글감이 오래 검색될지, 경쟁이 심한지 판단할 때 쓴다.",
    inputSchema: { keyword: z.string().min(1).describe("조사할 키워드") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keyword }) => {
    const hub = hubConfigFromEnv();
    if (!hub) return failure(HUB_MISSING);
    try {
      const searchAd = searchAdConfigFromEnv();
      const [research, insight, daily] = await Promise.all([
        researchKeyword(hub, keyword),
        searchAd ? fetchKeywordInsight(searchAd, keyword).catch(() => null) : null,
        fetchDailyTrends(hub, [keyword]).catch(() => null),
      ]);
      const points = daily?.get(keyword);
      const surge = points ? summarizeSurge(points) : null;
      const monthly = insight?.self?.totalSearches;
      const saturation = computeSaturation(monthly, research.blog?.total);
      const { trend, blog, kin, news, cafe, errors } = research;

      const lines = [`# ${keyword} 조사`];
      lines.push(`- 월간 검색량: ${monthly === undefined ? "조회 안 됨" : formatSearchCount(monthly)}`);
      if (trend) {
        lines.push(`- 검색 추이: ${trend.label} — ${trend.reason}`);
        lines.push(`  월별 상대값(최고=100): ${trend.points.map((p) => `${p.month} ${p.ratio}`).join(", ")}`);
      }
      if (surge && surge.label !== "데이터 부족") lines.push(`- 최근 7일 검색: ${formatSurge(surge)} (직전 4주 평균 대비)`);
      if (blog) {
        lines.push(`- 블로그 문서 수: ${blog.total.toLocaleString("ko-KR")}${saturation ? ` · 포화도 ${formatSaturation(saturation)}` : ""}`);
      }
      if (needsPivot(saturation)) lines.push("- 경쟁 판단: 대표 키워드라 경쟁이 셉니다. find_pivot_keywords로 연관어를 찾아 그 키워드로 쓰세요.");
      if (kin?.length) lines.push("", "## 실제 질문 (지식iN)", ...kin.map((q) => `- ${q.title}`));
      if (blog?.items.length) lines.push("", "## 상위 블로그 글", ...blog.items.map((b) => `- ${b.title} — ${b.blogger} (${b.date}) ${b.link}`));
      if (news?.length) lines.push("", "## 최신 뉴스", ...news.map((n) => `- ${n.title} (${n.date.slice(0, 10)}) ${n.link}`));
      if (cafe?.length) lines.push("", "## 카페 글", ...cafe.map((c) => `- ${c.title} — ${c.cafe}`));
      const failed = Object.entries(errors);
      if (failed.length) lines.push("", "## 조회 실패", ...failed.map(([name, message]) => `- ${name}: ${message}`));
      return text(lines.join("\n"));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "search_places",
  {
    title: "장소 검색",
    description: "네이버 지역 검색으로 장소의 이름·분류·주소·링크를 최대 5개 찾는다. 장소 유형 글에서 정확한 장소 정보를 확인할 때 쓴다. 지역명과 함께 검색하면 정확하다 (예: '성수동 브런치').",
    inputSchema: { query: z.string().min(1).describe("검색어 (지역명 + 장소 이름이나 업종)") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query }) => {
    const hub = hubConfigFromEnv();
    if (!hub) return failure(HUB_MISSING);
    try {
      const places = await searchPlaces(hub, query);
      if (!places.length) return text(`"${query}"로 찾은 장소가 없습니다.`);
      return text(
        [
          "| 이름 | 분류 | 도로명 주소 | 지번 주소 | 링크 |",
          "|---|---|---|---|---|",
          ...places.map((p) => `| ${p.title} | ${p.category} | ${p.roadAddress} | ${p.address} | ${p.link || "-"} |`),
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

const categoryCodes = Object.keys(SHOPPING_CATEGORIES) as [ShoppingCategory, ...ShoppingCategory[]];

server.registerTool(
  "get_shopping_trend",
  {
    title: "쇼핑 트렌드 조회",
    description: `네이버쇼핑 분야 안에서 키워드의 24개월 검색 클릭 추이를 조회한다. 리뷰 글의 상품이 지금 많이 찾는지, 시즌이 있는지 판단할 때 쓴다. 분야 코드: ${Object.entries(
      SHOPPING_CATEGORIES,
    )
      .map(([code, name]) => `${code}=${name}`)
      .join(", ")}`,
    inputSchema: {
      keyword: z.string().min(1).describe("상품 키워드 (예: 에어프라이어)"),
      category: z.enum(categoryCodes).describe("쇼핑 분야 코드"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ keyword, category }) => {
    const hub = hubConfigFromEnv();
    if (!hub) return failure(HUB_MISSING);
    try {
      const trend = summarizeTrend(await fetchShoppingTrend(hub, keyword, category));
      return text(
        [
          `# ${keyword} 쇼핑 트렌드 (${SHOPPING_CATEGORIES[category]})`,
          `- 해석: ${trend.label} — ${trend.reason}`,
          `- 월별 상대값(최고=100): ${trend.points.map((p) => `${p.month} ${p.ratio}`).join(", ")}`,
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

const planKeywordSchema = z.object({
  keyword: z.string().min(1).describe("키워드 (연관어로 돌렸으면 그 연관어)"),
  topic: z.enum(BLOG_TOPICS as [string, ...string[]]).describe("분야: 네이버 블로그 주제 분류 중 하나"),
  format: z.enum(NAVER_FORMATS).default("search").describe("search=검색형, home=홈판형"),
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("발행일 YYYY-MM-DD. 생략하면 오늘. 행사 전에 올릴 홈판형만 뒤 날짜"),
  life: z.enum(KEYWORD_LIVES).describe("수명: issue=지금 뜬 이슈(며칠이면 사그라듦), season=시즌(시기가 맞을 때 검색), steady=상시(제도·방법·비교). 계정당 이슈는 몫의 40%까지"),
  event: z
    .string()
    .min(1)
    .optional()
    .describe("같은 사건 묶음 이름 (예: '하객룩'·'결혼식 입장'이면 둘 다 '하정우 결혼식'). 이슈는 꼭 넣는다. 같은 사건은 계정 전체에서 하루 1편만 들어간다"),
  account: z.string().optional().describe("이 계정(이름)에 고정. 사용자가 계정을 정해 준 키워드만. 보통은 생략"),
});

server.registerTool(
  "assign_account_keywords",
  {
    title: "계정별 글감 나누기",
    description:
      "등록된 네이버 블로그 계정에 글감을 나눈다. total을 계정 수로 나눈 몫만큼, 우선순위 순서(keywords 순서)대로 그 분야를 맡은 계정에 넣고, 몫이 찬 계정의 키워드는 남긴다. 계정당 이슈는 몫의 40%까지(5편이면 2편), 같은 사건(event)은 계정 전체에서 1편만 넣고, 계정마다 올릴 시간(9·12·15·18·21시, 이슈를 앞에)을 붙인다. 결과는 오늘 계획으로 저장되어 save_draft가 계정·형식·발행일·편수를 대조한다. reset 없이 다시 부르면 오늘 계획에 이어 넣는다(모자란 계정 채우기). 계정이 등록돼 있을 때 네이버 글감을 고르면 반드시 이 도구로 나눈다.",
    inputSchema: {
      keywords: z.array(planKeywordSchema).min(1).max(60).describe("우선순위 높은 순서. 편수보다 넉넉히(1.5배쯤)"),
      total: z.number().int().min(1).max(60).optional().describe("전체 편수 (예: 15). 오늘 계획이 있으면 생략 가능, 처음이면 생략 시 계정 수 × 5"),
      reset: z.boolean().default(false).describe("true면 오늘 계획을 버리고 새로 나눈다 (사용자가 다시 고르자고 할 때만)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ keywords, total, reset }) => {
    try {
      const accounts = await readAccounts(DATA_DIR);
      if (!accounts.length) return failure("등록된 계정이 없습니다. 계정 없이 지금처럼 글감을 고르세요 (사용자는 웹 블로그 자동화 › 계정에서 등록할 수 있습니다).");
      const today = kstNow().date;
      const current = reset ? null : await readAccountPlan(DATA_DIR, today);
      const base =
        current && (total === undefined || total === current.total) ? current : { ...emptyPlan(accounts, today, total ?? accounts.length * 5), saved: current?.saved ?? [] };
      const problems = keywords.flatMap((k) => [
        ...(k.date && publishDateProblem(k.date, today) ? [`${k.keyword}: ${publishDateProblem(k.date, today)}`] : []),
        ...(k.account && !findAccount(accounts, k.account) ? [`${k.keyword}: 알 수 없는 계정 ${k.account} (등록된 계정: ${accounts.map((a) => a.name).join(", ")})`] : []),
      ]);
      if (problems.length) return failure(problems.join("\n"));
      const { plan, leftover } = assignAccountKeywords(
        accounts,
        keywords.map(({ account, ...k }) => ({ ...k, date: k.date ?? today, ...(account && { pin: findAccount(accounts, account)!.id }) })),
        base,
      );
      await writeAccountPlan(DATA_DIR, plan);
      return text(formatPlan(accounts, plan, leftover));
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "get_season_keywords",
  {
    title: "시즌 달력",
    description:
      "1~3달 뒤에 해마다 검색이 몰리는 시즌 키워드를 찾는다. 다음 1~2달의 씨앗(연말정산·종합소득세·추석 등 해마다 돌아오는 일정)의 연관 키워드 중 24개월 추이가 실제로 '시즌'이고 정점이 1~3달 뒤인 것만 남긴다. 네이버 글감을 고를 때 계정 몫의 정보형 자리(이슈 40% 밖)를 채울 후보로 먼저 부른다. 같은 날 다시 부르면 저장한 결과를 돌려준다 (API를 쓰지 않음).",
    inputSchema: {
      seeds: z.array(z.string().min(1)).max(10).optional().describe("씨앗을 직접 정할 때만 (예: 계정 분야의 시즌 주제). 생략하면 다음 1~2달 기본 씨앗"),
      refresh: z.boolean().default(false).describe("true면 오늘 저장한 결과를 무시하고 다시 찾는다"),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ seeds: input, refresh }) => {
    const { searchAd, hub } = briefSources();
    if (!searchAd) return failure("네이버 검색광고 키가 없습니다. apps/web/.env.local을 설정하세요.");
    if (!hub) return failure(`${HUB_MISSING} 시즌 판단에 검색 추이가 필요합니다.`);
    try {
      const today = kstNow().date;
      const seeds = input?.length ? input.map((s) => s.trim()).filter(Boolean) : seasonSeedsFor(today).seeds;
      const cached = refresh ? null : await readSeasonCache(DATA_DIR, today, seeds);
      const result = cached ?? (await findSeasonKeywords({ searchAd, hub }, seeds, today));
      if (!cached) await writeSeasonCache(DATA_DIR, result);
      const index = indexDraftsByKeyword(await listDrafts(DRAFTS_DIR));
      return text(formatSeasonTable(result, (k) => (index.get(normalizeKeyword(k)) ?? []).map((d) => d.file)));
    } catch (e) {
      return failure(e);
    }
  },
);

/** 글별 조회수 기록을 글별로 합친 것 (초안 상태·파일 이름의 수명·분야·형식·시간과 함께) */
async function loadPostPerformance() {
  const records = await readPostStats(DATA_DIR);
  if (!records.length) return [];
  const statuses = await readDraftStatuses(DATA_DIR);
  const drafts = new Map<string, DraftInfo>((await listDrafts(DRAFTS_DIR)).map((d) => [d.file, { date: d.date, format: d.format }]));
  return collectPosts(records, statuses, drafts);
}

server.registerTool(
  "record_post_stats",
  {
    title: "글별 조회수 기록",
    description:
      "네이버 블로그 계정 하나의 글별 조회수(크리에이터 어드바이저 › 콘텐츠 › 조회수 순위)를 기록하고, 제목을 그 계정 초안의 제목 후보와 맞춰 수명·분야·형식·올린 시간별 성과를 계산한다. 사용자가 조회수 순위 캡처나 복사 글을 주면 보이는 글의 제목·조회수를 빠짐없이 posts에 넣는다. 같은 계정·같은 기간을 다시 넣으면 바꾼다 (두 번 세지 않음). 계정이 여러 개면 계정마다 따로 부른다.",
    inputSchema: {
      account: z.string().min(1).describe("계정 이름 (list_accounts의 이름)"),
      start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("조회 기간 시작 YYYY-MM-DD (화면에 보이는 기간)"),
      end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("조회 기간 끝 YYYY-MM-DD"),
      posts: z
        .array(z.object({ title: z.string().min(1).describe("글 제목 그대로"), views: z.number().int().min(0).describe("그 기간 조회수") }))
        .min(1)
        .max(300)
        .describe("화면에 보이는 글 전부"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ account: accountInput, start, end, posts }) => {
    try {
      if (start > end) return failure(`기간이 거꾸로입니다: ${start} ~ ${end}`);
      const accounts = await readAccounts(DATA_DIR);
      const account = findAccount(accounts, accountInput);
      if (!account) return failure(`알 수 없는 계정: ${accountInput}. 등록된 계정: ${accounts.map((a) => a.name).join(", ") || "없음"}`);
      const statuses = await readDraftStatuses(DATA_DIR);
      const mine = (await listDrafts(DRAFTS_DIR)).filter((d) => d.platform === "naver" && statuses[d.file]?.account === account.id);
      const candidates = await Promise.all(
        mine.map(async (d) => ({ file: d.file, titles: parseDraft((await readDraftFile(DRAFTS_DIR, d.file)) ?? "").titles.map((t) => t.text) })),
      );
      const entries = posts.map((p) => ({ title: p.title.trim(), views: p.views, draft: matchDraft(p.title, candidates) }));
      const record = { account: account.id, start, end, recordedAt: new Date().toISOString(), posts: entries };
      await writePostStats(DATA_DIR, upsertRecord(await readPostStats(DATA_DIR), record));
      const missed = entries.filter((e) => !e.draft);
      const summary = formatPerformance([account], await readPostStats(DATA_DIR), await loadPostPerformance());
      return text(
        [
          `${account.name} ${start} ~ ${end}: 글 ${entries.length}편 기록, 초안과 연결 ${entries.length - missed.length}편.`,
          ...(missed.length
            ? [`연결 못 한 글 (toolhub 밖에서 쓴 글이거나 제목을 많이 고친 글): ${missed.slice(0, 10).map((e) => e.title).join(" / ")}${missed.length > 10 ? ` 외 ${missed.length - 10}편` : ""}`]
            : []),
          "",
          summary,
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "get_post_performance",
  {
    title: "글별 성과 보기",
    description:
      "record_post_stats로 쌓인 글별 조회수를 계정마다 수명(이슈·시즌·상시)·분야·형식·올린 시간별 글당 조회수와 상·하위 글로 보여 준다. 어떤 글감이 실제로 읽히는지, 계정의 주력 분야를 정할 때 쓴다.",
    inputSchema: {
      account: z.string().optional().describe("이 계정만 (이름). 생략하면 모든 계정"),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ account: accountInput }) => {
    try {
      const accounts = await readAccounts(DATA_DIR);
      const account = accountInput ? findAccount(accounts, accountInput) : null;
      if (accountInput && !account) return failure(`알 수 없는 계정: ${accountInput}. 등록된 계정: ${accounts.map((a) => a.name).join(", ") || "없음"}`);
      return text(formatPerformance(account ? [account] : accounts, await readPostStats(DATA_DIR), await loadPostPerformance()));
    } catch (e) {
      return failure(e);
    }
  },
);

/** 같은 플랫폼 최근 초안들의 추천 제목 (제목 점검용, 이 초안 제외, 최근 수정 순) */
async function recentTitles(platform: Platform | null, except: string) {
  const drafts = (await listDrafts(DRAFTS_DIR)).filter((d) => d.file !== except && d.platform === platform).slice(0, RECENT_TITLE_COUNT);
  const titles = await Promise.all(
    drafts.map(async (d) => {
      const { titles } = parseDraft((await readDraftFile(DRAFTS_DIR, d.file)) ?? "");
      return titles.find((t) => t.recommended)?.text ?? titles[0]?.text ?? null;
    }),
  );
  return titles.filter((t): t is string => t !== null);
}

/** 다른 계정의 같은 키워드 초안과 겹침 점검 (이 초안에 계정이 없으면 null) */
async function overlapFeedback(file: string, parsed: ReturnType<typeof parseDraft>, recommended: string | null) {
  const [all, statuses, accounts] = await Promise.all([listDrafts(DRAFTS_DIR), readDraftStatuses(DATA_DIR), readAccounts(DATA_DIR)]);
  const self = all.find((d) => d.file === file);
  const account = statuses[file]?.account;
  if (!self || !account) return null;
  const others = await Promise.all(
    draftsForKeyword(all, self.keyword)
      .filter((d) => d.file !== file && d.platform === self.platform && statuses[d.file]?.account && statuses[d.file]?.account !== account)
      .map(async (d) => {
        const other = parseDraft((await readDraftFile(DRAFTS_DIR, d.file)) ?? "");
        return {
          file: d.file,
          account: accountName(accounts, statuses[d.file]?.account) ?? "지운 계정",
          format: d.format,
          title: other.titles.find((t) => t.recommended)?.text ?? other.titles[0]?.text ?? null,
          opening: draftOpening(other.body),
        };
      }),
  );
  return accountOverlapFeedback({ format: self.format, title: recommended, opening: draftOpening(parsed.body) }, others);
}

/** 저장 결과에 붙일 분량·이미지 개수·제목·계정 겹침 안내 */
async function draftFeedback(file: string, content: string) {
  const parsed = parseDraft(content);
  const platform = draftPlatform(file);
  const recommended = parsed.titles.find((t) => t.recommended)?.text ?? parsed.titles[0]?.text ?? null;
  return [
    lengthFeedback(platform, parsed.body, draftFormat(file)),
    imageCountFeedback(parsed.body),
    titleFeedback(
      parsed.titles.map((t) => t.text),
      recommended,
      await recentTitles(platform, file),
    ),
    await overlapFeedback(file, parsed, recommended),
  ]
    .filter(Boolean)
    .map((line) => `${line}\n`)
    .join("");
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

server.registerTool(
  "save_draft",
  {
    title: "초안 저장",
    description:
      "완성한 초안을 저장소의 drafts/ 폴더에 마크다운 파일로 저장하고 경로를 돌려준다. 같은 이름이 있으면 덮어쓰지 않고 번호를 붙인다. 파일 이름의 날짜는 발행일(date, 생략하면 오늘)이고, 네이버 홈판형(format=home)은 이름 끝에 -home이 붙는다. 결과에 본문 글자 수·이미지 자리 개수(대표 썸네일 1 + 본문 5)·제목 점검이 나온다.",
    inputSchema: {
      keyword: z.string().min(1).describe("초안의 메인 키워드 (파일 이름에 쓰임)"),
      platform: platformSchema,
      content: z.string().min(1).describe("저장할 초안 전체 (마크다운)"),
      format: formatSchema,
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("발행일 YYYY-MM-DD (KST). 생략하면 오늘. 행사 1~3일 전에 올릴 홈판형처럼 오늘이 아닐 때만. 오늘부터 14일 안"),
      account: z.string().optional().describe("이 초안을 올릴 블로그 계정 이름 (get_writing_rules(planning)의 '계정별 글감'에 나온 이름). 계정이 등록돼 있지 않으면 생략"),
      topic: z.enum(BLOG_TOPICS as [string, ...string[]]).optional().describe("분야: 네이버 블로그 주제 분류 중 하나 (account와 함께)"),
      plan_keyword: z.string().optional().describe("assign_account_keywords 표의 키워드와 다른 키워드(연관어)로 저장할 때 표의 원래 키워드"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  async ({ keyword, platform, content, format, date, account: accountInput, topic, plan_keyword: planKeyword }) => {
    try {
      const today = kstNow().date;
      const problem = date ? publishDateProblem(date, today) : null;
      if (problem) return failure(problem);
      const accounts = await readAccounts(DATA_DIR);
      const account = accountInput ? findAccount(accounts, accountInput) : null;
      if (accountInput && !account) {
        return failure(
          accounts.length
            ? `알 수 없는 계정: ${accountInput}. 등록된 계정: ${accounts.map((a) => a.name).join(", ")}`
            : `등록된 계정이 없습니다. account 없이 저장하세요 (사용자가 웹 블로그 자동화 › 계정에서 등록할 수 있습니다).`,
        );
      }
      // 계정은 네이버 블로그 계정이라, 계정이 등록돼 있으면 네이버 초안은 계정을 꼭 정한다
      if (platform === "naver" && accounts.length && !account) {
        return failure(
          `계정이 등록돼 있어 네이버 초안은 account가 필요합니다. assign_account_keywords 표의 계정을 넣으세요. 등록된 계정: ${accounts.map((a) => a.name).join(", ")}`,
        );
      }
      await mkdir(DRAFTS_DIR, { recursive: true });
      const base = draftFileBase(date ?? today, keyword, platform, format);
      let file = path.join(DRAFTS_DIR, `${base}.md`);
      for (let n = 2; await exists(file); n++) file = path.join(DRAFTS_DIR, `${base}-${n}.md`);
      await writeFile(file, content.endsWith("\n") ? content : `${content}\n`);
      const name = path.basename(file);
      if (account || topic) await setDraftStatus(DATA_DIR, name, { account: account?.id, topic });
      // 오늘 계정 계획과 대조 (계정·형식·발행일·편수)
      let planNote = "";
      const connect = isConnectBody(content);
      const plan = platform === "naver" && account && !connect ? await readAccountPlan(DATA_DIR, today) : null;
      if (connect && account) {
        planNote = "쇼핑 커넥트 글이라 계정 계획(몫)과 대조하지 않았습니다.\n";
      } else if (plan && account) {
        const checked = checkAgainstPlan(accounts, plan, { account: account.id, file: name, keyword, planKeyword, format: format ?? "search", date: date ?? today });
        await writeAccountPlan(DATA_DIR, checked.plan);
        if (checked.item?.life || checked.slot) await setDraftStatus(DATA_DIR, name, { life: checked.item?.life, slot: checked.slot ?? undefined });
        planNote = `${checked.text}\n`;
      } else if (platform === "naver" && account) {
        planNote = "오늘 계정 계획이 없습니다. 여러 편을 계정별로 쓰는 중이면 assign_account_keywords로 먼저 나누세요.\n";
      }
      const when = date && date !== today ? `발행일 ${date} (그날 초안 목록에 보임)\n` : "";
      const kind = platform === "naver" ? `형식: ${NAVER_FORMAT_LABELS[format ?? "search"]}\n` : "";
      const owner = account ? `계정: ${account.name}${topic ? ` · 분야 ${topic}` : ""}\n` : "";
      return text(
        `저장했습니다: ${file}\n${kind}${owner}${when}${planNote}${await draftFeedback(name, content)}웹에서 미리보기·복사하려면 open_web(page="drafts", draft="${name}")을 호출하세요.`,
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "list_accounts",
  {
    title: "블로그 계정 목록",
    description:
      "toolhub 계정 탭에 등록된 네이버 블로그 계정을 모두 보여 준다: 이름·분야·초안 수·발행 수. 아직 초안이 없는 계정도 나온다. 계정이 몇 개인지, 어떤 계정·분야가 있는지 물으면 이 도구로 답한다 (list_drafts의 초안 기록으로 짐작하지 않는다).",
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const [accounts, statuses] = await Promise.all([readAccounts(DATA_DIR), readDraftStatuses(DATA_DIR)]);
      return text(formatAccounts(accounts, Object.values(statuses)));
    } catch (e) {
      return failure(e);
    }
  },
);

const draftFileSchema = z.string().min(1).describe("초안 파일 이름 (list_drafts·save_draft가 돌려준 이름, 예: 2026-10-30-국민연금-수령나이-tistory.md)");

server.registerTool(
  "list_drafts",
  {
    title: "초안 목록",
    description:
      "drafts/의 초안을 최근 수정 순으로 보여준다. 파일 이름·발행일·키워드·플랫폼(네이버는 검색형·홈판형)·계정·분야·상태(초안·발행됨, 글 주소, 지식iN 답변 수)·추천 제목·도입 첫 문장·사람이 채울 자리 수를 포함한다. keyword를 주면 같은 키워드(공백·구두점 무시)로 쓴 초안만 보여 주므로, 새 글을 쓰기 전에 이미 쓴 주제인지 확인할 때 쓴다.",
    inputSchema: {
      keyword: z.string().optional().describe("이 키워드로 쓴 초안만 (생략하면 전체)"),
      account: z.string().optional().describe("이 계정(이름)의 초안만 (생략하면 전체)"),
      limit: z.number().int().min(1).max(100).default(20),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ keyword, account: accountInput, limit }) => {
    try {
      const [all, statuses, accounts] = await Promise.all([listDrafts(DRAFTS_DIR), readDraftStatuses(DATA_DIR), readAccounts(DATA_DIR)]);
      const account = accountInput ? findAccount(accounts, accountInput) : null;
      if (accountInput && !account) return failure(`알 수 없는 계정: ${accountInput}. 등록된 계정: ${accounts.map((a) => a.name).join(", ") || "없음"}`);
      const drafts = (keyword ? draftsForKeyword(all, keyword) : all).filter((d) => matchesAccount(statuses[d.file], account?.id ?? null)).slice(0, limit);
      if (drafts.length === 0) return text(`${keyword ? `키워드 "${keyword}"의 ` : ""}${account ? `계정 ${account.name}의 ` : ""}초안이 없습니다.`);

      const rows = await Promise.all(
        drafts.map(async (d) => {
          const parsed = parseDraft((await readDraftFile(DRAFTS_DIR, d.file)) ?? "");
          const title = parsed.titles.find((t) => t.recommended)?.text ?? parsed.titles[0]?.text ?? "-";
          const count = (type: string) => parsed.markers.filter((m) => m.type === type).length;
          const cell = (v: string) => v.replace(/\|/g, "/");
          const entry = statuses[d.file];
          const status = `${DRAFT_STATUS_LABELS[effectiveStatus(entry)]}${entry?.url ? ` ${entry.url}` : ""}${entry?.answers?.length ? ` · 지식iN 답변 ${entry.answers.length}` : ""}`;
          const platform = d.platform ? `${PLATFORM_LABELS[d.platform]}${d.format ? ` ${NAVER_FORMAT_LABELS[d.format]}` : ""}` : "-";
          const owner = [accountName(accounts, entry?.account), entry?.topic].filter(Boolean).join(" · ") || "-";
          return `| ${d.file} | ${d.date ?? "-"} | ${platform} | ${cell(owner)} | ${cell(status)} | ${cell(title)} | ${cell(draftOpening(parsed.body) ?? "-")} | 이미지 ${count("image")} · 직접 작성 ${count("write")} · 확인 ${count("check")} |`;
        }),
      );
      return text(
        [
          `${keyword ? `"${keyword}" 초안` : "최근 초안"}${account ? ` (계정 ${account.name})` : ""} ${drafts.length}개 (전체 ${all.length}개)`,
          "| 파일 | 발행일 | 플랫폼 | 계정·분야 | 상태 | 추천 제목 | 도입 첫 문장 | 사람이 채울 자리 |",
          "|---|---|---|---|---|---|---|---|",
          ...rows,
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "read_draft",
  {
    title: "초안 읽기",
    description: "초안 파일 전체(마크다운)를 읽는다. 초안을 고치거나 검토할 때 쓴다.",
    inputSchema: { draft: draftFileSchema },
    annotations: { readOnlyHint: true },
  },
  async ({ draft }) => {
    const file = path.basename(draft);
    const content = await readDraftFile(DRAFTS_DIR, file);
    if (content === null) return failure(`초안을 찾을 수 없습니다: ${draft}. list_drafts로 파일 이름을 확인하세요.`);
    // 발행됨 초안은 읽기(인스타 재가공 등)는 되지만 고치지 않는다는 걸 앞에 알린다
    const blocked = draftEditBlocked(file, (await readDraftStatuses(DATA_DIR))[file]);
    return text(blocked ? `※ 발행됨 초안: 고치지 않는다 (update_draft가 거부함).\n\n${content}` : content);
  },
);

server.registerTool(
  "update_draft",
  {
    title: "초안 고치기",
    description:
      "이미 있는 초안 파일을 고친 전체 내용으로 덮어쓴다. 발행됨 상태인 초안은 거부한다 (정책: 발행한 글은 고치지 않음, 먼저 list_drafts로 상태 확인). 이전 버전은 drafts/.history/에 자동 보관된다. 없는 파일은 만들지 않으므로 새 초안은 save_draft를 쓴다. 일부만 고쳐도 content에는 초안 전체를 넣는다.",
    inputSchema: {
      draft: draftFileSchema,
      content: z.string().min(1).describe("고친 초안 전체 (마크다운)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  async ({ draft, content }) => {
    try {
      const file = path.basename(draft);
      const blocked = draftEditBlocked(file, (await readDraftStatuses(DATA_DIR))[file]);
      if (blocked) return failure(blocked);
      const result = await updateDraftFile(DRAFTS_DIR, file, content);
      if (!result) return failure(`초안을 찾을 수 없습니다: ${draft}. 새 초안이면 save_draft를 쓰세요.`);
      return text(`고쳤습니다: ${result.file}\n이전 버전: ${result.backup}\n${await draftFeedback(file, content)}웹에서 보려면 open_web(page="drafts", draft="${result.file}")`);
    } catch (e) {
      return failure(e);
    }
  },
);

/** toolhub 웹이 떠 있으면 { version, commit }, 아니면 null */
async function webHealth(url: string) {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    const data = (await res.json()) as { app?: string; version?: string; commit?: string | null };
    return data.app === "toolhub" ? { version: data.version ?? null, commit: data.commit?.slice(0, 7) ?? null } : null;
  } catch {
    return null;
  }
}

const commitLabel = (commit: CommitInfo | null) => (commit ? `main ${commit.short} ${commit.subject}` : "커밋 정보 없음");

server.registerTool(
  "get_version",
  {
    title: "toolhub 버전 확인",
    description:
      "Claude 앱에 연결된 toolhub(MCP 서버)의 버전과, 저장소의 최신 버전·커밋, 켜져 있는 toolhub 웹(3100·3000)의 버전을 보여 준다. 저장소가 더 새로우면 Claude 앱을 다시 켜야 적용된다고 알려 준다.",
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const [version, commit, mcpWeb, devWeb] = await Promise.all([readVersion(), mainCommit().catch(() => null), webHealth(WEB_URL), webHealth("http://localhost:3000")]);
      const stale = version !== STARTED.version || (commit && STARTED.commit && commit.hash !== STARTED.commit.hash);
      const started = STARTED.at.toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
      return text(
        [
          `Claude 앱에 연결된 toolhub: v${STARTED.version} (${commitLabel(STARTED.commit)}, ${started} 시작)`,
          `저장소 최신: v${version} (${commitLabel(commit)})`,
          stale
            ? "→ 저장소가 더 새롭습니다. Claude 앱을 완전히 껐다 켜야 새 도구·규칙이 적용됩니다."
            : "→ 최신입니다.",
          `toolhub 웹 (${WEB_URL}, open_web): ${mcpWeb ? `${mcpWeb.version ? `v${mcpWeb.version}` : "버전 정보 없음"}${mcpWeb.commit ? ` main ${mcpWeb.commit}` : ""}${commit && mcpWeb.commit && mcpWeb.commit !== commit.short ? " — 옛 커밋, open_web을 부르면 새 커밋으로 다시 켭니다" : ""}` : "꺼짐"}`,
          `toolhub 웹 (http://localhost:3000, npm run web): ${devWeb ? `${devWeb.version ? `v${devWeb.version}` : "버전 정보 없음"} (작업 폴더 코드)` : "꺼짐"}`,
          "크롬 확장 버전은 확장 패널 맨 아래에 보입니다.",
        ].join("\n"),
      );
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "open_web",
  {
    title: "toolhub 웹 열기",
    description:
      "toolhub 웹 대시보드를 브라우저로 연다. 웹은 항상 main 브랜치의 최신 커밋으로 실행되며, 꺼져 있거나 옛 커밋이면 (재)시작한 뒤 연다. 사용자가 웹·화면·대시보드를 열어 달라고 하면 쓴다. 준비 중이라는 응답을 받으면 잠시 후 다시 호출한다.",
    inputSchema: {
      page: z
        .enum(["tasks", "live", "discover", "history", "keyword", "drafts", "thumbnail", "reel", "caption"])
        .default("tasks")
        .describe(
          "tasks: 일정 관리, live: 실시간 키워드, discover: 주제로 키워드 찾기, history: 키워드 기록, keyword: 키워드 분석, drafts: 초안(발행 도우미), thumbnail: 썸네일 만들기, reel: 인스타 릴스 대본 점검, caption: 인스타 캡션 점검",
        ),
      view: z.enum(VIEWS).optional().describe("page=tasks일 때 보기: today(오늘), week(다음 7일), inbox(날짜 없음), all, done, board, calendar"),
      title: z.string().optional().describe("page=thumbnail일 때 미리 채울 제목 (*강조* 구문 가능)"),
      keyword: z.string().optional().describe("page=keyword일 때 분석할 키워드, page=discover일 때 찾을 주제 (쉼표로 여러 개)"),
      date: dateSchema.describe("page=history일 때 볼 날짜 (YYYY-MM-DD, 생략하면 오늘)"),
      draft: z.string().optional().describe("page=drafts일 때 열 초안 파일 이름 (save_draft가 돌려준 이름). 생략하면 초안 목록"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async ({ page, view, keyword, date, draft, title }) => {
    const q = (name: string, value: string | undefined) => (value ? `?${name}=${encodeURIComponent(value)}` : "");
    const pagePath = {
      tasks: `/tasks${q("view", view)}`,
      live: "/blog",
      discover: `/blog/discover${q("q", keyword)}`,
      history: `/blog/history${q("date", date)}`,
      keyword: `/blog/keyword${q("q", keyword)}`,
      drafts: draft ? `/blog/drafts/view${q("file", path.basename(draft))}` : "/blog/drafts",
      thumbnail: `/blog/thumbnail${q("title", title)}`,
      reel: "/insta/reel",
      caption: "/insta/caption",
    }[page];
    try {
      // 처음 실행이나 의존성이 바뀐 커밋은 npm install 때문에 오래 걸린다. 준비는 뒤에서 계속되고, 다시 호출하면 이어받는다
      const opening = openWeb(pagePath);
      const result = await Promise.race([opening, sleep(TOOL_SOFT_TIMEOUT_MS).then(() => null)]);
      if (!result) {
        opening.catch(() => {});
        return text(
          `main 최신 커밋으로 웹을 준비하고 있습니다 (새 커밋이면 빌드, 의존성이 바뀌었으면 설치 중). 30초~1분 뒤 다시 open_web을 호출하세요. 진행 로그: ${WEB_LOG_FILE}`,
        );
      }
      const { url, commit, action } = result;
      const what = { none: "", started: "웹 서버를 시작하고 ", restarted: "새 커밋으로 웹 서버를 재시작하고 " }[action];
      return text(`${what}브라우저로 열었습니다: ${url}\n실행 중인 버전: main ${commit.short} ${commit.subject}`);
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerTool(
  "stop_web",
  {
    title: "toolhub 웹 서버 끄기",
    description: "open_web으로 시작한 toolhub 웹 서버를 끈다. 터미널에서 직접 실행한 웹 서버는 끄지 않는다.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async () => {
    try {
      const { stopped } = await stopWeb();
      return text(stopped ? `웹 서버(${WEB_URL})를 껐습니다.` : "open_web으로 켠 웹 서버가 없습니다.");
    } catch (e) {
      return failure(e);
    }
  },
);

server.registerPrompt(
  "blog_draft",
  {
    title: "블로그 초안 작성",
    description: "키워드·플랫폼·유형을 받아 규칙과 브리프를 담은 초안 작성 요청을 만든다.",
    argsSchema: {
      keyword: z.string().describe("글을 쓸 키워드"),
      platform: z.string().optional().describe("tistory | blogger | naver (기본 tistory)"),
      type: z.string().optional().describe("info(정보) | review(리뷰) | place(장소) (기본 info)"),
      structure: z.string().optional().describe("구성 A | B | C | D (생략하면 무작위)"),
    },
  },
  async ({ keyword, platform, type, structure }) => {
    const target: Platform = PLATFORMS.find((p) => p === platform) ?? "tistory";
    const writingType: WritingType = WRITING_TYPES.find((t) => t === type) ?? "info";
    const pickedStructure = STRUCTURES.find((s) => s === structure?.toUpperCase());
    const [rules, brief] = await Promise.all([
      writingRules(target, writingType),
      buildWritingBrief(briefSources(), keyword, target, { type: writingType, structure: pickedStructure }),
    ]);
    return {
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `아래 규칙에 따라 ${PLATFORM_LABELS[target]}용 ${WRITING_TYPE_LABELS[writingType]} 블로그 초안을 작성해 주세요. 사실은 웹 검색으로 확인하고, 다 쓰면 save_draft로 저장해 주세요.\n\n${rules}\n\n---\n\n${brief}`,
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "pick_topics",
  {
    title: "오늘의 글감 고르기",
    description: "그날 뜬 키워드 중 블로그 글로 쓸 만한 주제를 고르는 요청을 만든다.",
    argsSchema: { date: z.string().optional().describe("YYYY-MM-DD (생략하면 오늘)") },
  },
  async ({ date = kstNow().date }) => {
    const day = await readDay(DATA_DIR, date);
    const briefing = day?.keywords.length ? formatPlanningBriefing(date, day.keywords) : `[글감 브리핑]\n날짜: ${date}\n(기록 없음)`;
    return {
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: `아래 규칙에 따라 글감을 골라 주세요.\n\n${await planningRules()}\n\n---\n\n${briefing}` },
        },
      ],
    };
  },
);

registerTaskTools(server, DATA_DIR);
registerInstaTools(server, PROMPTS_DIR);

await server.connect(new StdioServerTransport());
console.error(`toolhub MCP 서버 시작 (data: ${DATA_DIR})`);
