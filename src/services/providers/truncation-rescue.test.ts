// src/services/providers/truncation-rescue.test.ts

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractLastSummaryBlock,
  rescueFromTruncatedStdout,
  appendOnce,
  SUMMARY_BLOCK_INSTRUCTION,
} from './truncation-rescue.js';

/** agy SUCCESS 봉투 형태(agy-parse.test.ts 픽스처와 같은 구조)에 SUMMARY가 들어간 응답. */
function agyEnvelopeWith(response: string): string {
  return JSON.stringify({
    conversation_id: 'a7a7e2be-4168-4f5c-9c77-8fe2decb4232',
    status: 'SUCCESS',
    response,
    duration_seconds: 5.68,
    num_turns: 1,
    usage: { input_tokens: 16530, output_tokens: 308, thinking_tokens: 300, cache_read_tokens: 0, total_tokens: 16838 },
  });
}

describe('extractLastSummaryBlock', () => {
  test('마지막 완전한 블록을 돌려준다', () => {
    const text = '본문\n<SUMMARY>\n첫 요약\n</SUMMARY>\n더 본문\n<SUMMARY>둘째 요약</SUMMARY>\n';
    assert.equal(extractLastSummaryBlock(text), '둘째 요약');
  });

  test('뒤 블록이 닫히기 전에 잘리면 앞의 완전한 블록', () => {
    const text = '<SUMMARY>완전</SUMMARY> ... <SUMMARY>잘린 요약 시작';
    assert.equal(extractLastSummaryBlock(text), '완전');
  });

  test('블록 없음 / 빈 문자열 → null', () => {
    assert.equal(extractLastSummaryBlock('요약 없음'), null);
    assert.equal(extractLastSummaryBlock(''), null);
    assert.equal(extractLastSummaryBlock('<SUMMARY></SUMMARY>'), null);
  });
});

describe('rescueFromTruncatedStdout', () => {
  test('잘린 agy 봉투에서 SUMMARY를 unescape해 복구한다', () => {
    const body = '긴 본문 ' + 'x'.repeat(200) + '\n<SUMMARY>\n결론 "A"\n- 지적 1\n</SUMMARY>\n뒤에 더 있음';
    const full = agyEnvelopeWith(body);
    // </SUMMARY> 뒤 임의 지점에서 잘림 (봉투가 닫히지 않음)
    const cut = full.slice(0, full.indexOf('</SUMMARY>') + '</SUMMARY>'.length + 5);
    assert.throws(() => JSON.parse(cut), '잘린 입력은 봉투로 파싱되면 안 된다');
    assert.equal(rescueFromTruncatedStdout(cut), '결론 "A"\n- 지적 1');
  });

  test('agy는 <, >를 \\u003c, \\u003e로 이스케이프한다 (실측) — 그래도 찾는다', () => {
    // 2026-09-03 agy 1.1.24 truncate-probe raw stdout 조각
    const raw = '...severe outages.\\n\\n\\u003cSUMMARY\\u003e\\nGenerous timeouts beat retries. PROBE_OK\\n\\u003c/SUMMARY\\u003e\\n","duration_seconds":16.69';
    assert.equal(rescueFromTruncatedStdout(raw), 'Generous timeouts beat retries. PROBE_OK');
  });

  test('escape가 없는 평문에서도 동작한다', () => {
    assert.equal(rescueFromTruncatedStdout('a <SUMMARY>plain</SUMMARY> b'), 'plain');
  });

  test('SUMMARY가 없으면 null', () => {
    assert.equal(rescueFromTruncatedStdout(agyEnvelopeWith('본문만').slice(0, 40)), null);
  });
});

describe('appendOnce', () => {
  test('지시를 한 번만 붙인다', () => {
    const once = appendOnce('너는 전문가다', SUMMARY_BLOCK_INSTRUCTION);
    assert.ok(once.includes('<SUMMARY>'));
    assert.equal(appendOnce(once, SUMMARY_BLOCK_INSTRUCTION), once);
  });

  test('base가 없어도 안전', () => {
    assert.ok(appendOnce(undefined, SUMMARY_BLOCK_INSTRUCTION).includes('<SUMMARY>'));
  });
});
