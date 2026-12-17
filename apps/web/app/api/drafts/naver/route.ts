import { draftNameInfo, draftSlots, listDrafts, naverDraftsFor, parseDraft, readAccountPlans, readDraftFile, readDraftStatuses } from "@toolhub/collector";
import { DATA_DIR, DRAFTS_DIR } from "../../../../lib/data";

export const dynamic = "force-dynamic";

const todayKst = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });

/**
 * GET /api/drafts/naver?date=YYYY-MM-DD&account=계정id → { date, drafts: [{ file, keyword, format, title }] }
 * 크롬 확장 "초안" 메뉴: 그날(발행일) 올릴 네이버 초안. 발행됨은 빼고, 계정 계획 표의 올릴 시간 순 (계획에 없으면 뒤에 작성 순).
 * account가 없으면 모든 계정, "none"이면 계정을 정하지 않은 초안만
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const asked = params.get("date") ?? "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : todayKst();
  const account = params.get("account") || null;
  const [all, statuses, plans] = await Promise.all([listDrafts(DRAFTS_DIR), readDraftStatuses(DATA_DIR), readAccountPlans(DATA_DIR)]);
  const drafts = await Promise.all(
    naverDraftsFor(all, statuses, date, account, draftSlots(plans)).map(async (d) => {
      const { titles } = parseDraft((await readDraftFile(DRAFTS_DIR, d.file)) ?? "");
      const title = titles.find((t) => t.recommended)?.text ?? titles[0]?.text ?? draftNameInfo(d.file).keyword;
      return { file: d.file, keyword: d.keyword, format: d.format, title };
    }),
  );
  return Response.json({ date, drafts });
}
