// src/services/providers/truncation-rescue.ts
//
// 잘린 출력 구제 (zen-mcp-server clink의 <SUMMARY> 절단 처리에서 가져온 패턴).
//
// 전문가 시스템 프롬프트에 "긴 답변 끝에 <SUMMARY>…</SUMMARY> 블록"을 요구해 두면,
// stdout이 버퍼 상한에서 잘리거나(cli-spawner maxBuffer) 모델이 최대 출력 토큰에
// 걸려 본문이 중간에서 끝나도 마지막 완전한 SUMMARY 블록만은 살릴 수 있다.
// 순수 함수만 둔다 — 프로바이더가 잘림을 감지했을 때 호출한다.

/** 전 전문가 시스템 프롬프트에 붙는 지시. outputSchema 호출에는 붙이지 않는다 (JSON만 내야 하므로). */
export const SUMMARY_BLOCK_INSTRUCTION = `

## 출력 규칙
답변이 길어질 수 있으면 답변 맨 끝에 <SUMMARY> … </SUMMARY> 블록으로 핵심 결론과
지적 사항을 15줄 이내로 요약하세요. 블록은 반드시 완결된 형태로 닫으세요.`;

const SUMMARY_RE = /<SUMMARY>([\s\S]*?)<\/SUMMARY>/g;

/** 같은 지시가 두 번 붙지 않게 시스템 프롬프트 끝에 1회만 추가한다. */
export function appendOnce(base: string | undefined, addition: string): string {
  const b = base ?? '';
  return b.includes(addition.trim()) ? b : `${b}${addition}`;
}

/** 텍스트 안의 마지막 완전한 <SUMMARY>…</SUMMARY> 블록 본문. 없으면 null. */
export function extractLastSummaryBlock(text: string): string | null {
  if (!text) return null;
  let last: string | null = null;
  for (const m of text.matchAll(SUMMARY_RE)) last = m[1].trim();
  return last && last.length > 0 ? last : null;
}

/**
 * 잘린 JSON 봉투 원문(stdout)에서 SUMMARY를 복구한다.
 *
 * agy/claude는 응답을 JSON 봉투의 문자열 필드에 담으므로 raw stdout 안에서는
 * 줄바꿈이 \\n, 따옴표가 \\" 로 escape돼 있다. 마지막 완전한 블록을 찾아
 * JSON 문자열 규칙으로 되돌린다. 되돌리기에 실패하면 escape된 원문을 그대로 준다.
 */
export function rescueFromTruncatedStdout(stdout: string): string | null {
  // agy(Go json.Marshal)는 HTML-safe 이스케이프로 '<'를 <, '>'를 >로 쓴다
  // (2026-09-03 truncate-probe 실측). 태그를 찾기 전에 되돌린다.
  const unescapedTags = stdout.replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>');
  const fragment = extractLastSummaryBlock(unescapedTags);
  if (!fragment) return null;
  try {
    const unescaped = JSON.parse(`"${fragment}"`);
    return typeof unescaped === 'string' && unescaped.trim() ? unescaped.trim() : fragment;
  } catch {
    return fragment;
  }
}
