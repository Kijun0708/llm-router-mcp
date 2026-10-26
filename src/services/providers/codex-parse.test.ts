// src/services/providers/codex-parse.test.ts
//
// 픽스처는 2026-08-07 codex 0.146.1 실측 NDJSON 그대로다.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { scanCodexNdjson, unwrapCodexErrorMessage } from './codex-parse.js';
import { classifyCodexFailure } from './codex-provider.js';

/**
 * 실측: codex exec - --json --sandbox read-only --skip-git-repo-check --ephemeral -o file
 *
 * 주목: item_0는 사용자 ~/.codex/config.toml의 deprecated features.codex_hooks 때문에
 * **매 실행마다** 나오는 error item이다. 이걸 실패 신호로 쓰면 모든 호출이 실패한다.
 */
const REAL_RUN = [
  `{"type":"thread.started","thread_id":"019fda76-51e7-7b80-9b01-ce202462ae14"}`,
  `{"type":"item.completed","item":{"id":"item_0","type":"error","message":"\`[features].codex_hooks\` is deprecated. Use \`[features].hooks\` instead."}}`,
  `{"type":"turn.started"}`,
  `{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"PROBE_OK"}}`,
  `{"type":"turn.completed","usage":{"input_tokens":21255,"cached_input_tokens":1408,"cache_write_input_tokens":0,"output_tokens":18,"reasoning_output_tokens":9}}`,
].join('\n');

/**
 * 실측 (2026-10-26 codex 0.164.0): 목록에서 사라진 모델로 호출하면 exit 1.
 *   echo "Reply with just: OK" | codex exec - --json --model gpt-5.5 --sandbox read-only \
 *     --skip-git-repo-check --ephemeral -c model_reasoning_effort=high
 * stderr는 비어 있다. item_0는 무해한 advisory 경고이고, 진짜 원인은 최상위 error와
 * turn.failed에 API 응답 JSON을 한 번 더 감싼 문자열로 온다. 0.154.0에서 gpt-6.1-sol을
 * 불렀을 때도 같은 모양이었다.
 */
const MODEL_NOT_FOUND_RUN = [
  `{"type":"thread.started","thread_id":"01a1773f-381d-7ac0-8c73-f2886bc6840c"}`,
  `{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for \`gpt-5.5\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."}}`,
  `{"type":"turn.started"}`,
  `{"type":"error","message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.\\",\\"code\\":\\"model_not_found\\"}}"}`,
  `{"type":"turn.failed","error":{"message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.\\",\\"code\\":\\"model_not_found\\"}}"}}`,
].join('\n');

describe('scanCodexNdjson', () => {
  test('agent_message를 추출한다', () => {
    const scan = scanCodexNdjson(REAL_RUN);
    assert.equal(scan.lastAgentMessage, 'PROBE_OK');
  });

  test('turn.completed의 토큰 사용량을 매핑한다', () => {
    const scan = scanCodexNdjson(REAL_RUN);
    assert.deepEqual(scan.usage, {
      inputTokens: 21255,
      outputTokens: 18,
      reasoningTokens: 9,
      cachedInputTokens: 1408,
      totalTokens: 21273,
    });
  });

  test('error item을 수집하되 agent_message는 그대로 살아 있다', () => {
    // 이 조합(deprecation error + 정상 응답)이 이 사용자의 매 실행 실제 모습이다.
    const scan = scanCodexNdjson(REAL_RUN);
    assert.equal(scan.errors.length, 1);
    assert.match(scan.errors[0], /codex_hooks.*deprecated/);
    assert.equal(scan.lastAgentMessage, 'PROBE_OK', 'error item이 응답을 죽이면 안 된다');
  });

  test('command_execution 등 다른 item 타입은 답변으로 오염되지 않는다', () => {
    const withExec = [
      `{"type":"item.completed","item":{"id":"i0","type":"command_execution","command":"ls -la","output":"file1\\nfile2"}}`,
      `{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"진짜 답변"}}`,
    ].join('\n');
    const scan = scanCodexNdjson(withExec);
    assert.equal(scan.lastAgentMessage, '진짜 답변');
  });

  test('agent_message가 여러 개면 마지막이 이긴다', () => {
    const multi = [
      `{"type":"item.completed","item":{"type":"agent_message","text":"중간 생각"}}`,
      `{"type":"item.completed","item":{"type":"agent_message","text":"최종 답변"}}`,
    ].join('\n');
    assert.equal(scanCodexNdjson(multi).lastAgentMessage, '최종 답변');
  });

  test('빈 텍스트 agent_message는 무시한다', () => {
    const withEmpty = [
      `{"type":"item.completed","item":{"type":"agent_message","text":"실제 답변"}}`,
      `{"type":"item.completed","item":{"type":"agent_message","text":"   "}}`,
    ].join('\n');
    assert.equal(scanCodexNdjson(withEmpty).lastAgentMessage, '실제 답변');
  });

  test('비 JSON 줄은 조용히 건너뛴다 (codex는 상태 줄을 섞어 낸다)', () => {
    const mixed = `Reading prompt from stdin...\n${REAL_RUN}\nDone.`;
    const scan = scanCodexNdjson(mixed);
    assert.equal(scan.lastAgentMessage, 'PROBE_OK');
    assert.equal(scan.errors.length, 1);
  });

  test('빈 입력도 안전하다', () => {
    const scan = scanCodexNdjson('');
    assert.equal(scan.lastAgentMessage, undefined);
    assert.deepEqual(scan.errors, []);
    assert.equal(scan.usage, undefined);
  });

  test('예전 5단 폴백처럼 raw stdout을 답변으로 뱉지 않는다', () => {
    // 구조를 못 알아보면 lastAgentMessage는 undefined여야 한다.
    // 이전 parseResponse는 여기서 NDJSON 원문을 "답변"으로 반환했다.
    const unrecognized = `{"type":"some.new.event","payload":{"text":"이건 답변이 아니다"}}`;
    const scan = scanCodexNdjson(unrecognized);
    assert.equal(scan.lastAgentMessage, undefined);
  });

  test('정상 실행에는 fatalError가 없다', () => {
    assert.equal(scanCodexNdjson(REAL_RUN).fatalError, undefined);
  });
});

describe('scanCodexNdjson — 턴 실패 원인 (model_not_found 실측)', () => {
  test('turn.failed의 감싼 JSON을 풀어 fatalError로 낸다', () => {
    const scan = scanCodexNdjson(MODEL_NOT_FOUND_RUN);
    assert.equal(
      scan.fatalError,
      "[400 model_not_found] The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."
    );
  });

  test('advisory error item은 errors에만 남고 fatalError가 되지 않는다', () => {
    const scan = scanCodexNdjson(MODEL_NOT_FOUND_RUN);
    assert.equal(scan.errors.length, 1);
    assert.match(scan.errors[0], /Model metadata for `gpt-5\.5` not found/);
    assert.doesNotMatch(scan.fatalError ?? '', /Model metadata/);
  });

  test('turn.failed가 없으면 마지막 최상위 error 이벤트로 떨어진다', () => {
    const withoutTurnFailed = MODEL_NOT_FOUND_RUN.split('\n').filter((l) => !l.includes('"turn.failed"')).join('\n');
    assert.match(scanCodexNdjson(withoutTurnFailed).fatalError ?? '', /^\[400 model_not_found\]/);
  });

  test('classifyCodexFailure: 실측 출력이 bad_model로 분류된다 (예전엔 unknown)', () => {
    const scan = scanCodexNdjson(MODEL_NOT_FOUND_RUN);
    const detail = [scan.fatalError, ...scan.errors].join('\n');
    assert.equal(classifyCodexFailure(scan.fatalError, detail), 'bad_model');
    // 예전 경로: advisory 경고만으로 분류하면 unknown이었다
    assert.equal(classifyCodexFailure(undefined, scan.errors.join('\n')), 'unknown');
  });

  test('classifyCodexFailure: fatalError가 분류 불가면 전체 진단 텍스트로 떨어진다', () => {
    assert.equal(classifyCodexFailure('something odd', 'stderr: 429 Too Many Requests'), 'quota');
  });
});

describe('unwrapCodexErrorMessage', () => {
  test('JSON이 아니면 원문 그대로', () => {
    assert.equal(unwrapCodexErrorMessage('  stream disconnected  '), 'stream disconnected');
  });

  test('error.message가 없는 JSON도 원문 그대로', () => {
    assert.equal(unwrapCodexErrorMessage('{"foo":1}'), '{"foo":1}');
  });

  test('code가 없으면 type을 태그로 쓴다', () => {
    assert.equal(
      unwrapCodexErrorMessage('{"status":500,"error":{"type":"server_error","message":"boom"}}'),
      '[500 server_error] boom'
    );
  });
});
