// src/utils/structured-output.test.ts

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { parseStructuredText, validateStructured, withSchemaFallback } from './structured-output.js';
import { CliProviderError } from '../services/providers/types.js';

describe('parseStructuredText', () => {
  test('순수 JSON 객체', () => {
    assert.deepEqual(parseStructuredText('{"answer":"PROBE_OK"}'), { answer: 'PROBE_OK' });
  });

  test('```json 펜스 안의 JSON', () => {
    const text = '결과입니다:\n```json\n{"choice": 2, "reason": "b"}\n```\n끝.';
    assert.deepEqual(parseStructuredText(text), { choice: 2, reason: 'b' });
  });

  test('앞뒤 잡담이 붙은 JSON', () => {
    const text = 'Sure! Here it is: {"a":1} Hope that helps.';
    assert.deepEqual(parseStructuredText(text), { a: 1 });
  });

  test('배열도 허용', () => {
    assert.deepEqual(parseStructuredText('[{"x":1}]'), [{ x: 1 }]);
  });

  test('잡담 속 단일 요소 배열이 객체로 벗겨지지 않는다 (review_code 실측 지적)', () => {
    assert.deepEqual(parseStructuredText('결과: [{"choice": 1}] 완료'), [{ choice: 1 }]);
  });

  test('앞선 ```ts 블록이 뒤의 ```json 블록을 가리지 않는다 (review_code 실측 지적)', () => {
    const text = '설명:\n```ts\nconst a = { b: 1 };\n```\n답:\n```json\n{"choice": 2, "reason": "r"}\n```';
    assert.deepEqual(parseStructuredText(text), { choice: 2, reason: 'r' });
  });

  test('JSON이 아니면 undefined (throw 금지)', () => {
    assert.equal(parseStructuredText('그냥 텍스트'), undefined);
    assert.equal(parseStructuredText(''), undefined);
    assert.equal(parseStructuredText(undefined), undefined);
    assert.equal(parseStructuredText('42'), undefined); // 원시값은 구조화 결과가 아니다
  });
});

describe('validateStructured', () => {
  const schema = z.object({ choice: z.number().int(), reason: z.string() });

  test('shape이 맞으면 파싱된 값', () => {
    assert.deepEqual(validateStructured({ choice: 1, reason: 'r' }, schema, 't'), { choice: 1, reason: 'r' });
  });

  test('shape이 틀리면 undefined (자유 텍스트 폴백용)', () => {
    assert.equal(validateStructured({ choice: 'one' }, schema, 't'), undefined);
    assert.equal(validateStructured(undefined, schema, 't'), undefined);
    assert.equal(validateStructured(null, schema, 't'), undefined);
  });
});

describe('withSchemaFallback', () => {
  const schema = { type: 'object' };

  test('스키마가 없으면 1회만 실행', async () => {
    const calls: unknown[] = [];
    await withSchemaFallback(undefined, async s => { calls.push(s); return 'ok'; }, 't');
    assert.deepEqual(calls, [undefined]);
  });

  test('성공하면 스키마 1회만', async () => {
    const calls: unknown[] = [];
    const r = await withSchemaFallback(schema, async s => { calls.push(s); return 'ok'; }, 't');
    assert.equal(r, 'ok');
    assert.deepEqual(calls, [schema]);
  });

  test('스키마 관련 bad_request면 스키마 없이 재실행', async () => {
    const calls: unknown[] = [];
    const r = await withSchemaFallback(schema, async s => {
      calls.push(s);
      if (s) throw new CliProviderError('bad_request', 'agy', 'm', 'invalid json schema');
      return 'plain';
    }, 't');
    assert.equal(r, 'plain');
    assert.deepEqual(calls, [schema, undefined]);
  });

  test('스키마와 무관한 bad_request는 재실행하지 않는다 (체인 중복 실행 방지)', async () => {
    const calls: unknown[] = [];
    await assert.rejects(
      withSchemaFallback(schema, async s => {
        calls.push(s);
        throw new CliProviderError('bad_request', 'codex', 'm', 'invalid argument: --sandbox');
      }, 't'),
      /invalid argument/
    );
    assert.deepEqual(calls, [schema]);
  });

  test('quota 등 다른 kind는 재실행 없이 그대로 던진다', async () => {
    const calls: unknown[] = [];
    await assert.rejects(
      withSchemaFallback(schema, async s => {
        calls.push(s);
        throw new CliProviderError('quota', 'agy', 'm', 'quota exceeded');
      }, 't'),
      /quota/
    );
    assert.deepEqual(calls, [schema]);
  });
});
