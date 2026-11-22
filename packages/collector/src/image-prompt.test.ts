import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bodySections, buildImagePrompt, countImageSlots, imageCountFeedback, photoSlots, sentencesWithoutNumbers, spreadPick, stripNumbers } from "./image-prompt.ts";

const naverBody = `11월인 지금, 홈택스 '연말정산 미리보기'에서 모의계산을 바로 돌려볼 수 있어요.

■ 연말정산 미리보기 메뉴가 사라졌어요

사라진 게 아니라 기간에만 열리는 서비스예요. 2026년 귀속 미리보기는 10월 28일부터 운영돼요.

■ 결과가 '납부'로 나오면 정말 더 내야 하나요?

[이미지: 모의계산 결과 화면 | alt: 결과 화면 | 추천: 직접 캡처]

★ 납부로 나왔다면 12월 31일 전에 바꿀 수 있는 항목부터 보세요.`;

describe("bodySections", () => {
  it("네이버 ■ 소제목과 첫 문단 (이미지 자리·★ 표시는 빼고)", () => {
    assert.deepEqual(bodySections(naverBody), [
      { heading: "연말정산 미리보기 메뉴가 사라졌어요", lead: "사라진 게 아니라 기간에만 열리는 서비스예요. 2026년 귀속 미리보기는 10월 28일부터 운영돼요." },
      { heading: "결과가 '납부'로 나오면 정말 더 내야 하나요?", lead: "납부로 나왔다면 12월 31일 전에 바꿀 수 있는 항목부터 보세요." },
    ]);
  });

  it("HTML 본문(티스토리)의 h2·h3", () => {
    const html = "<p>도입 문장입니다 열 글자 넘게.</p><h2>캠핑 의자 고르는 법</h2><p>무게와 높이를 먼저 봐야 합니다.</p><h3>접이식 &amp; 릴렉스</h3><p>허리가 편한 쪽은 릴렉스 체어예요.</p>";
    assert.deepEqual(
      bodySections(html).map((s) => [s.heading, s.lead]),
      [
        ["캠핑 의자 고르는 법", "무게와 높이를 먼저 봐야 합니다."],
        ["접이식 & 릴렉스", "허리가 편한 쪽은 릴렉스 체어예요."],
      ],
    );
  });
});

describe("spreadPick", () => {
  it("많으면 처음·끝 포함해 고르게, 적으면 그대로", () => {
    assert.deepEqual(spreadPick([1, 2, 3, 4, 5, 6, 7], 4), [1, 3, 5, 7]);
    assert.deepEqual(spreadPick([1, 2], 4), [1, 2]);
    // 하나만 고르면 가운데 (예전에는 0으로 나눠 undefined가 나와 프롬프트 만들기가 멈췄다)
    assert.deepEqual(spreadPick([1, 2, 3, 4, 5], 1), [3]);
    assert.deepEqual(spreadPick([1, 2, 3], 0), []);
  });
});

describe("숫자 걷어내기 (숫자가 있으면 그림에 숫자·글자가 들어가기 쉬움)", () => {
  it("소제목은 단위가 붙은 숫자와 괄호만 지우고, 4대보험 같은 이름은 둔다", () => {
    assert.equal(stripNumbers("국민성장펀드 500만원, 얼마나 돌려받나요?"), "국민성장펀드, 얼마나 돌려받나요?");
    assert.equal(stripNumbers("64년생 국민연금 수령나이"), "국민연금 수령나이");
    assert.equal(stripNumbers("고향사랑기부, 20만원까지 해도 될까요?"), "고향사랑기부, 해도 될까요?");
    assert.equal(stripNumbers("2026년 연말정산 바뀐 점(총정리)"), "연말정산 바뀐 점");
    assert.equal(stripNumbers("4대보험 계산기 사용법"), "4대보험 계산기 사용법");
    // 이어진 숫자와 남는 조사도 함께 (예전: "주 15·20 면", "둘 다 이상 쓰고 로")
    assert.equal(stripNumbers("주 15·20·30시간이면 월급이 얼마일까요?"), "주 월급이 얼마일까요?");
    assert.equal(stripNumbers("방법 3: 둘 다 3개월 이상 쓰고 1년 6개월로"), "방법 3: 둘 다 이상 쓰고");
    assert.equal(stripNumbers("아침 8시 입실, 몇 시에 집을 나서야 할까?"), "아침 입실, 몇 시에 집을 나서야 할까?");
  });

  it("첫 문단은 숫자가 들어간 문장을 통째로 뺀다", () => {
    assert.equal(
      sentencesWithoutNumbers("사라진 게 아니라 기간에만 열리는 서비스예요. 2026년 귀속 미리보기는 10월 28일부터 운영돼요."),
      "사라진 게 아니라 기간에만 열리는 서비스예요.",
    );
    assert.equal(sentencesWithoutNumbers("500만원의 40%예요."), "");
  });
});

const photoBody = `[이미지: 생새우와 새우젓을 나란히 놓고 찍은 사진 | alt: 비교 | 추천: 직접 촬영]

■ 생새우와 새우젓, 뭐가 다를까요?

[표: 구분 | 특징]
생새우 | 시원한 맛을 더해요

생새우는 김장 양념에 시원한 맛을 더해 줘요.

[이미지: 위 표를 캡처한 이미지 | alt: 표 | 추천: 표 캡처]

■ 신선한 생새우 고르는 법

[이미지: 신선한 생새우를 가까이서 찍은 사진(투명한 껍질) | alt: 고르는 법 | 추천: 직접 촬영]

■ 색이 변했는데 써도 될까요?

암모니아 냄새가 나면 버리는 게 맞아요.

[이미지: 생새우 신선도 체크리스트 이미지 | alt: 체크리스트 | 추천: 직접 제작]

■ 시세는 어디서 보나요?

[이미지: 근로계약서 조항을 찍은 사진 | alt: 계약서 | 추천: 직접 촬영]

수산시장 앱에서 오늘 시세를 볼 수 있어요.`;

describe("photoSlots (초안의 사진 자리)", () => {
  it("직접 촬영·무료 사진만, 화면·표·서류·직접 제작 카드는 뺀다. 어느 소제목 아래인지 함께", () => {
    assert.deepEqual(photoSlots(photoBody), {
      thumbnail: null,
      slots: [
        { heading: "", scene: "생새우와 새우젓을 나란히 놓고 찍은 사진", index: 1 },
        { heading: "신선한 생새우 고르는 법", scene: "신선한 생새우를 가까이서 찍은 사진(투명한 껍질)", index: 3 },
      ],
    });
  });

  it("본문 첫 줄의 대표 썸네일은 따로, 본문 이미지 번호에서 빼고 센다 (예전 장면 있는 형식도)", () => {
    const found = photoSlots(`[이미지: 대표 썸네일: 식탁에서 서류를 정리하는 직장인 | alt: a | 추천: AI 생성]\n\n■ 소제목\n\n[이미지: 은행 창구 앞 | alt: b | 추천: AI 생성]`);
    assert.equal(found.thumbnail, "식탁에서 서류를 정리하는 직장인");
    assert.deepEqual(found.slots, [{ heading: "소제목", scene: "은행 창구 앞", index: 1 }]);
    const now = photoSlots(`[이미지: 대표 썸네일 | alt: a | 추천: 썸네일 만들기]\n\n■ 소제목\n\n[이미지: 은행 창구 앞 | alt: b | 추천: AI 생성]`);
    assert.equal(now.thumbnail, "");
    assert.deepEqual(now.slots, [{ heading: "소제목", scene: "은행 창구 앞", index: 1 }]);
  });
});

describe("buildImagePrompt", () => {
  it("초안의 사진 자리를 그 장면 그대로 넣고, 남은 장은 사진 자리가 없는 소제목으로. 본문 순서대로", () => {
    const prompt = buildImagePrompt({ title: "김장용 생새우", keyword: "김장용생새우", body: photoBody });
    const items = prompt.split(/\[이미지 목록[^\]]*\]\n/)[1]!.split("\n\n")[0]!.split("\n");
    assert.deepEqual(items, [
      "1. 본문 이미지 1번 (도입부): 생새우와 새우젓을 나란히 놓고 찍은 사진",
      '2. "생새우와 새우젓, 뭐가 다를까요?" 부분 (내용: 생새우는 김장 양념에 시원한 맛을 더해 줘요.)',
      '3. 본문 이미지 3번 ("신선한 생새우 고르는 법"): 신선한 생새우를 가까이서 찍은 사진 — 투명한 껍질',
      '4. "색이 변했는데 써도 될까요?" 부분 (내용: 암모니아 냄새가 나면 버리는 게 맞아요.)',
      '5. "시세는 어디서 보나요?" 부분 (내용: 수산시장 앱에서 오늘 시세를 볼 수 있어요.)',
    ]);
    assert.match(prompt, /'본문 이미지'는 적힌 장면 그대로/);
  });

  it("새 규칙 초안(대표 썸네일 + AI 생성 5개)은 본문 5장이 초안 번호와 1:1, 썸네일은 빼고, 화면이란 말이 있어도 넣고 alt는 따로 받지 않는다", () => {
    const scenes = ["식탁에서 노트북 화면을 보며 지출을 정리하는 직장인", "은행 창구 앞에서 번호표를 기다리는 사람", "카드 명세서와 계산기가 놓인 책상", "퇴근길 지하철에서 휴대폰을 보는 사람", "거실에서 서류를 나눠 정리하는 부부"];
    const body = [
      "[이미지: 대표 썸네일 | alt: t | 추천: 썸네일 만들기]",
      ...scenes.map((scene, i) => `■ 소제목 ${i + 1}\n\n본문 문장입니다 열 글자 넘게.\n\n[이미지: ${scene} | alt: a | 추천: AI 생성]`),
    ].join("\n\n");
    const prompt = buildImagePrompt({ title: "t", keyword: "연말정산", body });
    const items = prompt.split(/\[이미지 목록[^\]]*\]\n/)[1]!.split("\n\n")[0]!.split("\n");
    assert.equal(items.length, 5);
    assert.match(prompt, /이미지 5장을 만들어/);
    assert.doesNotMatch(prompt, /썸네일/);
    assert.equal(items[0], '1. 본문 이미지 1번 ("소제목 1"): 식탁에서 노트북 화면을 보며 지출을 정리하는 직장인');
    assert.equal(items[4], '5. 본문 이미지 5번 ("소제목 5"): 거실에서 서류를 나눠 정리하는 부부');
    assert.doesNotMatch(prompt, /대체 텍스트/);
  });

  it("이미지 자리가 없는 예전 초안은 소제목, 모자라면 주제로 채워 항상 5장. 단서에 숫자가 남지 않는다", () => {
    const prompt = buildImagePrompt({ title: "연말정산 모의계산 6가지", keyword: "연말정산모의계산", body: naverBody });
    const items = prompt.split(/\[이미지 목록[^\]]*\]\n/)[1]!.split("\n\n")[0]!.split("\n");
    assert.equal(items.length, 5);
    assert.equal(items[0], '1. "연말정산 미리보기 메뉴가 사라졌어요" 부분 (내용: 사라진 게 아니라 기간에만 열리는 서비스예요.)');
    assert.match(items[4]!, /^5\. 글 주제\("연말정산모의계산"\)/);
    assert.match(prompt, /대체 텍스트/);
    assert.doesNotMatch(items.slice(0, 3).join("\n"), /\d{2,}/);
  });

  it("한 답변에 5장을 모두 요청하고, 블로그용 규칙(AI 티·화면 글자·구도)을 담는다", () => {
    const prompt = buildImagePrompt({ title: "t", keyword: "캠핑", body: null });
    assert.match(prompt, /이번 답변 하나에서 1번부터 5번까지 모두/);
    assert.doesNotMatch(prompt, /"다음"/);
    assert.match(prompt, /스마트폰으로 직접 찍은 듯한/);
    assert.match(prompt, /화면은 흐리게/);
    assert.match(prompt, /서로 다른 장면·구도/);
    assert.match(prompt, /글자·숫자·로고·워터마크를 넣지 않기/);
  });

  it("장면 여러 개를 한 장(격자·콜라주)으로 합치지 말라고 맨 앞과 맨 끝에 적는다", () => {
    const prompt = buildImagePrompt({ title: "t", keyword: "캠핑", body: null });
    assert.match(prompt.split("\n")[0]!, /서로 다른 이미지 파일 5개/);
    assert.match(prompt, /이미지 1장에는 목록의 장면 1개만/);
    assert.match(prompt, /격자.*콜라주.*분할 화면/);
    assert.match(prompt.trim().split("\n").at(-1)!, /따로따로 5장/);
  });

  it("일러스트 스타일은 사진 규칙 대신 일러스트 규칙", () => {
    const prompt = buildImagePrompt({ title: "t", keyword: "캠핑", body: null, style: "illustration" });
    assert.match(prompt, /플랫 일러스트/);
    assert.doesNotMatch(prompt, /스마트폰으로/);
    assert.match(prompt, /^5\. /m);
  });
});

describe("이미지 개수 점검 (저장 결과)", () => {
  const slot = (scene: string) => `[이미지: ${scene} | alt: a | 추천: AI 생성]`;
  const draft = (n: number, thumbnail = true) =>
    [thumbnail ? "[이미지: 대표 썸네일 | alt: t | 추천: 썸네일 만들기 | 문구: a / b]" : "", "도입", ...Array.from({ length: n }, (_, i) => `■ 소제목 ${i + 1}\n\n${slot(`장면 ${i + 1}`)}`)].join("\n\n");

  it("대표 썸네일과 본문 이미지를 따로 센다 (추천 방식과 상관없이)", () => {
    assert.deepEqual(countImageSlots(`${draft(4)}\n\n[이미지: 화면 | alt: b | 추천: 직접 캡처]`), { thumbnails: 1, body: 5 });
  });

  it("썸네일 1 + 본문 5면 null", () => {
    assert.equal(imageCountFeedback(draft(5)), null);
    assert.equal(imageCountFeedback(null), null);
  });

  it("본문 4개면 모자란 개수와 채우는 법 (2026-11-19 하루 15편이 모두 4개)", () => {
    const message = imageCountFeedback(draft(4))!;
    assert.match(message, /본문 이미지 4개 \(기준 5개\)/);
    assert.match(message, /update_draft/);
    assert.match(message, /이미지 자리가 없는 소제목/);
  });

  it("본문이 많거나 대표 썸네일이 없으면 알린다", () => {
    assert.match(imageCountFeedback(draft(6))!, /본문 이미지 6개.*\n- 많으면/);
    const noThumb = imageCountFeedback(draft(5, false))!;
    assert.match(noThumb, /대표 썸네일 자리 0개/);
    assert.doesNotMatch(noThumb, /본문 이미지/);
  });
});
