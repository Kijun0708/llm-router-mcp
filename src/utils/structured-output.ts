// src/utils/structured-output.ts
//
// 구조화 출력(JSON Schema 강제) 공통 유틸.
//
// 세 CLI 모두 최종 응답을 JSON Schema로 강제하는 옵션이 있다
// (agy/claude `--json-schema`, codex `--output-schema`). 이 파일은
//   1) CLI가 돌려준 텍스트를 JSON으로 되살리는 관대한 파서,
//   2) zod로 shape을 검증하고 실패하면 undefined로 떨어뜨리는 검증기,
//   3) 스키마가 거부(bad_request)됐을 때 스키마 없이 1회 재실행하는 폴백
// 을 제공한다. 툴 계층은 이걸로 "구조화 결과가 있으면 쓰고 없으면 자유 텍스트"를
// 일관되게 처리한다.

import type { z } from 'zod';
import { kindOf } from './errors.js';
import { logger } from './logger.js';

/** JSON Schema 객체. 프로바이더 argv에 그대로 직렬화된다. */
export type JsonSchema = Record<string, unknown>;

/**
 * 텍스트가 JSON이면 파싱한다. 순수 JSON, ```json 펜스, 앞뒤 잡담이 붙은 JSON을
 * 허용한다. 아니면 undefined. 절대 throw하지 않는다.
 */
export function parseStructuredText(text: string | undefined | null): unknown | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const candidates: string[] = [trimmed];

  // 코드 펜스: ```json 블록을 전부(g) 우선 후보로, 그다음 언어 태그 없는/다른 펜스.
  // (2026-09-03 review_code 실측 지적: 옵셔널 (?:json)? + 첫 매치만 잡으면 앞선
  //  ```ts 설명 블록이 JSON 블록을 가린다)
  for (const m of trimmed.matchAll(/```json\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());
  for (const m of trimmed.matchAll(/```[a-z]*\s*([\s\S]*?)```/gi)) candidates.push(m[1].trim());

  // 앞뒤 잡담: 첫 여는 괄호 ~ 마지막 닫는 괄호.
  // 먼저 나오는 괄호 종류를 먼저 시도한다 — '[{"a":1}]'에서 '{'를 먼저 잡으면
  // 최상위 배열이 벗겨진 객체가 나온다 (2026-09-03 review_code 실측 지적).
  const firstObj = trimmed.indexOf('{');
  const lastObj = trimmed.lastIndexOf('}');
  const firstArr = trimmed.indexOf('[');
  const lastArr = trimmed.lastIndexOf(']');
  const objSlice = firstObj >= 0 && lastObj > firstObj ? trimmed.slice(firstObj, lastObj + 1) : undefined;
  const arrSlice = firstArr >= 0 && lastArr > firstArr ? trimmed.slice(firstArr, lastArr + 1) : undefined;
  const arrayFirst = firstArr >= 0 && (firstObj < 0 || firstArr < firstObj);
  for (const c of arrayFirst ? [arrSlice, objSlice] : [objSlice, arrSlice]) {
    if (c) candidates.push(c);
  }

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed !== null && typeof parsed === 'object') return parsed;
    } catch {
      // 다음 후보
    }
  }
  return undefined;
}

/**
 * zod로 검증한다. 실패하면 warn 로그와 함께 undefined — 툴 계층이 자유 텍스트로
 * 폴백할 수 있도록 throw하지 않는다.
 */
export function validateStructured<T>(
  value: unknown,
  schema: z.ZodType<T>,
  label: string
): T | undefined {
  if (value === undefined || value === null) return undefined;
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // 이슈에 모델 출력 원문(received 값)이 통째로 실리지 않도록 경로/코드/메시지만 남긴다.
  logger.warn(
    {
      label,
      issues: result.error.issues.slice(0, 5).map(i => ({
        path: i.path.join('.'),
        code: i.code,
        message: String(i.message).slice(0, 120),
      })),
    },
    'Structured output failed schema validation, falling back to free text'
  );
  return undefined;
}

/**
 * 스키마를 붙여 실행하고, CLI가 스키마 자체를 거부(bad_request)하면 스키마 없이
 * 1회 재실행한다. bad_request는 ERROR_POLICY상 다음 모델/폴백 전문가 모두 금지라
 * 스키마 거부가 곧 요청 사망이 되기 때문이다. 다른 kind는 그대로 전파한다.
 */
export async function withSchemaFallback<R>(
  schema: JsonSchema | undefined,
  run: (schema?: JsonSchema) => Promise<R>,
  label: string
): Promise<R> {
  if (!schema) return run(undefined);
  try {
    return await run(schema);
  } catch (err) {
    // bad_request 전부를 스키마 거부로 보면 무관한 400에도 15~20분짜리 체인을 두 번 돌린다
    // (2026-09-03 review_code 실측 지적). 메시지가 스키마/JSON을 언급할 때만 재실행.
    const msg = err instanceof Error ? err.message : String(err);
    if (kindOf(err) !== 'bad_request' || !/schema|json/i.test(msg)) throw err;
    logger.warn(
      { label, error: err instanceof Error ? err.message : String(err) },
      'Output schema rejected by CLI, retrying without schema'
    );
    return run(undefined);
  }
}
