import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { BlogAccount } from "./accounts.ts";
import { applyStatusPatch, sanitizeStatusEntry, type DraftStatusMap } from "./draft-status.ts";
import {
  collectPosts,
  formatPerformance,
  groupPerformance,
  matchDraft,
  performancePlanningNote,
  readPostStats,
  upsertRecord,
  writePostStats,
  type DraftInfo,
  type PostStatRecord,
} from "./post-stats.ts";

const drafts = [
  { file: "2026-12-17-연말정산-naver.md", titles: ["연말정산 간소화 서비스 오픈일, 2027년 달라지는 점 정리", "연말정산 간소화 일정"] },
  { file: "2026-12-17-하객룩-naver.md", titles: ["하정우 결혼식 하객룩, 김태리 드레스 브랜드는?"] },
];

describe("글별 성과: 제목 맞추기", () => {
  it("같은 제목·문장부호만 다른 제목·조금 고친 제목은 맞추고, 다른 글은 null", () => {
    assert.equal(matchDraft("연말정산 간소화 서비스 오픈일, 2027년 달라지는 점 정리", drafts), drafts[0]!.file);
    assert.equal(matchDraft("연말정산 간소화 서비스 오픈일 2027년 달라지는 점 정리!", drafts), drafts[0]!.file);
    assert.equal(matchDraft("하정우 결혼식 하객룩 김태리 드레스 브랜드 정리", drafts), drafts[1]!.file);
    assert.equal(matchDraft("[2027] 연말정산 간소화 일정", drafts), drafts[0]!.file);
    assert.equal(matchDraft("겨울 캠핑 난로 추천", drafts), null);
    assert.equal(matchDraft("   ", drafts), null);
  });
});

describe("글별 성과: 기록과 묶기", () => {
  const record = (start: string, posts: PostStatRecord["posts"], account = "acc-a"): PostStatRecord => ({ account, start, end: start, recordedAt: "2026-12-17T00:00:00.000Z", posts });

  it("같은 계정·같은 기간은 바꾸고, 기간 순으로", () => {
    const a = record("2026-12-08", [{ title: "x", views: 1, draft: null }]);
    const b = record("2026-12-01", [{ title: "x", views: 2, draft: null }]);
    const records = upsertRecord(upsertRecord([a], b), { ...a, posts: [] });
    assert.deepEqual(
      records.map((r) => [r.start, r.posts.length]),
      [
        ["2026-12-01", 1],
        ["2026-12-08", 0],
      ],
    );
  });

  it("글별로 합치고 수명·분야·형식·시간으로 묶는다", () => {
    const statuses: DraftStatusMap = {
      "a.md": { status: "published", account: "acc-a", topic: "비즈니스·경제", life: "season", slot: "15:00" },
      "b.md": { status: "published", account: "acc-a", topic: "패션·미용", life: "issue", slot: "09:00" },
      "c.md": { status: "published", account: "acc-a", topic: "비즈니스·경제", life: "steady", slot: "18:00" },
    };
    const info = new Map<string, DraftInfo>([
      ["a.md", { date: "2026-12-01", format: "search" }],
      ["b.md", { date: "2026-12-01", format: "search" }],
      ["c.md", { date: "2026-12-02", format: "home" }],
    ]);
    const records = [
      record("2026-12-01", [
        { title: "A", views: 100, draft: "a.md" },
        { title: "B", views: 300, draft: "b.md" },
        { title: "모르는 글", views: 50, draft: null },
      ]),
      record("2026-12-08", [
        { title: "A", views: 400, draft: "a.md" },
        { title: "B", views: 10, draft: "b.md" },
        { title: "C", views: 200, draft: "c.md" },
        { title: "모르는  글", views: 5, draft: null },
      ]),
    ];
    const posts = collectPosts(records, statuses, info);
    assert.deepEqual(
      posts.map((p) => [p.title, p.views, p.periods, p.life]),
      [
        ["A", 500, 2, "season"],
        ["B", 310, 2, "issue"],
        ["모르는 글", 55, 2, null],
        ["C", 200, 1, "steady"],
      ],
    );
    assert.deepEqual(
      groupPerformance(posts, (p) => p.topic ?? "모름").map((g) => [g.label, g.posts, g.average]),
      [
        ["비즈니스·경제", 2, 350],
        ["패션·미용", 1, 310],
        ["모름", 1, 55],
      ],
    );

    const accounts = [{ id: "acc-a", name: "이슈장인", topics: [] }] as unknown as BlogAccount[];
    const text = formatPerformance(accounts, records, posts);
    assert.match(text, /## 이슈장인 \(2026-12-01 ~ 2026-12-08, 기록 2번, 글 4편 중 초안과 연결 3편\)/);
    assert.match(text, /- 수명: 시즌 500 \(1편\) · 이슈 310 \(1편\) · 상시 200 \(1편\) · 모름 55 \(1편\)/);
    assert.match(text, /- 형식: 검색형 405 \(2편\) · 홈판형 200 \(1편\) · 모름 55 \(1편\)/);
    assert.match(text, /- 올린 시간: 15:00 500 \(1편\) · 09:00 310 \(1편\) · 18:00 200 \(1편\)/);
    assert.match(text, /- 상위: A \(500, 시즌 · 비즈니스·경제\)/);
    assert.match(formatPerformance(accounts, [], []), /아직 기록된/);

    // 계획 요약: 글 5편 아래 계정은 빼고, 2편 이상인 묶음만
    assert.equal(performancePlanningNote(accounts, posts), null);
    const many = [...posts, { ...posts[0]!, key: "x", title: "A2" }, { ...posts[3]!, key: "y", title: "C2" }];
    const note = performancePlanningNote(accounts, many);
    assert.match(note ?? "", /- 이슈장인: 수명 시즌 500 \(2편\) · 상시 200 \(2편\) \/ 잘 되는 분야 비즈니스·경제 350 \(4편\)/);
  });

  it("파일: 없으면 빈 목록, 쓰고 읽기", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "toolhub-stats-"));
    try {
      assert.deepEqual(await readPostStats(dir), []);
      const records = [record("2026-12-01", [{ title: "A", views: 1, draft: null }])];
      await writePostStats(dir, records);
      assert.deepEqual(await readPostStats(dir), records);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("초안 상태: 수명·올릴 시간", () => {
  it("넣고 지우고, 잘못된 값은 거절, 가져오기도 남긴다", () => {
    const next = applyStatusPatch(undefined, { life: "season", slot: "15:00" });
    assert.deepEqual(next, { status: "draft", life: "season", slot: "15:00" });
    assert.deepEqual(applyStatusPatch(next as never, { life: "", slot: "" }), { status: "draft" });
    assert.match(String(applyStatusPatch(undefined, { life: "hot" as never })), /알 수 없는 수명/);
    assert.match(String(applyStatusPatch(undefined, { slot: "9시" })), /알 수 없는 시간/);
    assert.deepEqual(sanitizeStatusEntry({ status: "published", life: "issue", slot: "09:00" }), { status: "published", life: "issue", slot: "09:00" });
    assert.deepEqual(sanitizeStatusEntry({ status: "published", life: "x", slot: "x" }), { status: "published" });
  });
});
