// src/services/providers/agy-stream-parse.test.ts
//
// 픽스처는 2026-09-03 agy 1.1.24 `--input-format stream-json --output-format stream-json`
// 2턴 세션의 실측 stdout 그대로다 (fixtures/agy-stream-1.1.24.ndjson). 손으로 만들지 말 것.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgyStreamLine, encodeAgyUserTurn } from './agy-stream-parse.js';
import { classifyAgy } from './agy-parse.js';

// dist-test/services/providers/ → 소스의 fixtures/
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, '..', '..', '..', 'src', 'services', 'providers', 'fixtures', 'agy-stream-1.1.24.ndjson');
const LINES = readFileSync(FIXTURE, 'utf-8').split(/\r?\n/).filter(l => l.trim());

describe('parseAgyStreamLine — 실측 픽스처', () => {
  test('7줄: init 1, step 4, result 2', () => {
    const events = LINES.map(parseAgyStreamLine);
    assert.equal(events.length, 7);
    assert.deepEqual(events.map(e => e?.type), ['init', 'step', 'step', 'result', 'step', 'step', 'result']);
  });

  test('init은 conversation_id와 model을 준다', () => {
    const e = parseAgyStreamLine(LINES[0]);
    assert.ok(e && e.type === 'init');
    assert.equal(e.conversationId, 'b2644d17-1e50-4abe-9f9a-368dbfe184cc');
    assert.equal(e.model, 'gemini-3.8-flash-medium');
  });

  test('result 봉투는 classifyAgy로 그대로 분류된다 (에러 분류 단일 소스)', () => {
    const results = LINES.map(parseAgyStreamLine).filter(e => e?.type === 'result');
    assert.equal(results.length, 2);
    for (const r of results) {
      if (!r || r.type !== 'result') throw new Error('unreachable');
      const out = classifyAgy(r.envelope, '', 0, '');
      assert.ok(out.ok);
      assert.equal(out.content, 'PROBE_OK');
      assert.ok(out.usage && out.usage.inputTokens > 0);
    }
  });

  test('num_turns는 누적값이고 conversation_id는 세션 내내 같다', () => {
    const results = LINES.map(parseAgyStreamLine).filter((e): e is Extract<ReturnType<typeof parseAgyStreamLine>, { type: 'result' }> => e?.type === 'result');
    assert.equal(results[0].envelope.num_turns, 1);
    assert.equal(results[1].envelope.num_turns, 2);
    assert.equal(results[0].envelope.conversation_id, results[1].envelope.conversation_id);
  });

  test('비JSON / event 없는 JSON / 답 안의 JSON은 null', () => {
    assert.equal(parseAgyStreamLine('plain text'), null);
    assert.equal(parseAgyStreamLine('{"status":"SUCCESS","usage":{}}'), null);
    assert.equal(parseAgyStreamLine(''), null);
  });

  test('result인데 봉투 모양이 아니면 other로 격하 (오인 방지)', () => {
    const e = parseAgyStreamLine('{"event":"result","result":{"foo":1}}');
    assert.deepEqual(e, { type: 'other', event: 'result' });
  });
});

describe('encodeAgyUserTurn', () => {
  test('NDJSON 한 줄 + 개행', () => {
    const line = encodeAgyUserTurn('안녕\n둘째 줄');
    assert.ok(line.endsWith('\n'));
    assert.deepEqual(JSON.parse(line), { event: 'user', message: { content: '안녕\n둘째 줄' } });
    assert.equal(line.slice(0, -1).includes('\n'), false, '본문 개행은 escape돼야 한다');
  });
});
