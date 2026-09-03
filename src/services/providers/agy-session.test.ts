// src/services/providers/agy-session.test.ts
//
// 가짜 spawn 핸들을 주입해 세션 상태 기계를 검증한다. result 줄은 실측 픽스처 형식.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgySession, AgySessionPool, buildAgySessionArgs } from './agy-session.js';
import type { CliSessionHandle } from './cli-spawner.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function resultLine(response: string, numTurns: number, status: 'SUCCESS' | 'ERROR' = 'SUCCESS', error?: string): string {
  return JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'b2644d17-1e50-4abe-9f9a-368dbfe184cc',
      status,
      response,
      error,
      duration_seconds: 1.7,
      num_turns: numTurns,
      usage: { input_tokens: 14516, output_tokens: 31, thinking_tokens: 27, cache_read_tokens: 0, total_tokens: 14547 },
    },
  });
}

interface Fake {
  handle: CliSessionHandle;
  written: string[];
  emitLine: (line: string) => void;
  emitExit: (code: number | null) => void;
  killed: boolean;
  ended: boolean;
}

function fakeSpawn(): { spawn: () => CliSessionHandle; fakes: Fake[] } {
  const fakes: Fake[] = [];
  const spawn = () => {
    const lineCbs: Array<(l: string) => void> = [];
    const exitCbs: Array<(c: number | null, e: string) => void> = [];
    let alive = true;
    const f: Fake = {
      written: [],
      killed: false,
      ended: false,
      emitLine: (l) => lineCbs.forEach(cb => cb(l)),
      emitExit: (c) => { alive = false; exitCbs.forEach(cb => cb(c, 'stderr tail')); },
      handle: {
        pid: 4242,
        write: (line) => { if (!alive) return false; f.written.push(line); return true; },
        onLine: (cb) => { lineCbs.push(cb); },
        onExit: (cb) => { exitCbs.push(cb); },
        end: () => { f.ended = true; },
        kill: () => { f.killed = true; alive = false; },
        get alive() { return alive; },
      },
    };
    fakes.push(f);
    return f.handle;
  };
  return { spawn, fakes };
}

const OPTS = { model: 'gemini-3.8-flash-medium', sandbox: 'read-only' as const, turnTimeoutMs: 2000 };

describe('buildAgySessionArgs', () => {
  test('stream-json 양방향, --print 없음, --effort 없음, read-only면 --sandbox', () => {
    const args = buildAgySessionArgs({ ...OPTS, workspaceDir: 'C:\\w' });
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.equal(args.includes('--print'), false);
    assert.equal(args.includes('--effort'), false);
    assert.ok(args.includes('--sandbox'));
    assert.ok(args.includes('--dangerously-skip-permissions'));
    assert.deepEqual(args.filter((_, i) => args[i - 1] === '--add-dir'), ['C:\\w']);
  });
});

describe('AgySession', () => {
  test('두 턴이 직렬로 나가고 각자 result를 받는다', async () => {
    const { spawn, fakes } = fakeSpawn();
    const s = new AgySession('k', OPTS, { spawn, cliPath: 'agy' });
    const f = fakes[0];

    const p1 = s.send('첫 질문');
    await sleep(5);
    assert.equal(f.written.length, 1);
    assert.deepEqual(JSON.parse(f.written[0]), { event: 'user', message: { content: '첫 질문' } });

    const p2 = s.send('둘째 질문');
    await sleep(5);
    assert.equal(f.written.length, 1, '첫 result 전에는 둘째 턴을 쓰지 않는다');

    f.emitLine('{"event":"init","conversation_id":"b2644d17-1e50-4abe-9f9a-368dbfe184cc","init":{"model":"gemini-3.8-flash-medium"}}');
    f.emitLine(resultLine('PROBE_OK\n', 1));
    const r1 = await p1;
    assert.equal(r1.content, 'PROBE_OK');
    assert.equal(s.turns, 1);
    assert.equal(s.conversationId, 'b2644d17-1e50-4abe-9f9a-368dbfe184cc');

    await sleep(5);
    assert.equal(f.written.length, 2);
    f.emitLine(resultLine('둘째\n', 2));
    const r2 = await p2;
    assert.equal(r2.content, '둘째');
    assert.equal(s.turns, 2);
    s.close();
  });

  test('프로세스가 죽으면 대기 중인 턴은 network로 reject (1회 실행 경로로 폴백 가능)', async () => {
    const { spawn, fakes } = fakeSpawn();
    const s = new AgySession('k', OPTS, { spawn, cliPath: 'agy' });
    const p = s.send('q');
    await sleep(5);
    fakes[0].emitExit(1);
    await assert.rejects(p, (e: { kind?: string }) => e.kind === 'network');
    assert.equal(s.alive, false);
  });

  test('result가 ERROR + quota면 classifyAgy 경유해 quota kind (분류 단일 소스)', async () => {
    const { spawn, fakes } = fakeSpawn();
    const s = new AgySession('k', OPTS, { spawn, cliPath: 'agy' });
    const p = s.send('q');
    await sleep(5);
    fakes[0].emitLine(resultLine('', 1, 'ERROR', 'Error: RESOURCE_EXHAUSTED quota exceeded'));
    await assert.rejects(p, (e: { kind?: string }) => e.kind === 'quota');
    assert.equal(s.alive, false, '실패한 세션은 닫힌다');
  });

  test('턴 타임아웃이면 timeout으로 reject하고 세션을 닫는다', async () => {
    const { spawn, fakes } = fakeSpawn();
    const s = new AgySession('k', { ...OPTS, turnTimeoutMs: 30 }, { spawn, cliPath: 'agy' });
    const p = s.send('q');
    await assert.rejects(p, (e: { kind?: string }) => e.kind === 'timeout');
    assert.equal(s.alive, false);
    assert.ok(fakes[0].ended);
  });

  test('idle 타임아웃이 지나면 세션을 닫는다', async () => {
    const { spawn, fakes } = fakeSpawn();
    const s = new AgySession('k', { ...OPTS, idleTimeoutMs: 20 }, { spawn, cliPath: 'agy' });
    const p = s.send('q');
    await sleep(5);
    fakes[0].emitLine(resultLine('ok', 1));
    await p;
    await sleep(40);
    assert.equal(s.alive, false);
    assert.ok(fakes[0].ended);
  });
});

describe('AgySessionPool', () => {
  test('같은 키는 재사용, maxTurns 도달 시 새 세션', async () => {
    const { spawn, fakes } = fakeSpawn();
    const pool = new AgySessionPool({ spawn, cliPath: 'agy' });
    const opts = { ...OPTS, maxTurns: 2 };
    const a = pool.acquire('d1:gemini_blank_1', opts);
    assert.equal(pool.acquire('d1:gemini_blank_1', opts), a);
    assert.equal(fakes.length, 1);

    const p1 = a.send('1'); await sleep(5); fakes[0].emitLine(resultLine('r1', 1)); await p1;
    const p2 = a.send('2'); await sleep(5); fakes[0].emitLine(resultLine('r2', 2)); await p2;
    assert.ok(a.exhausted);

    const b = pool.acquire('d1:gemini_blank_1', opts);
    assert.notEqual(b, a);
    assert.equal(fakes.length, 2);
    assert.ok(fakes[0].ended, '소진된 세션은 닫힌다');

    assert.equal(pool.closeByPrefix('d1:'), 1);
    assert.equal(pool.snapshot().length, 0);
  });
});
