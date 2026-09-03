// src/services/thread-store.test.ts

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createThreadStore, snapshotReferencedFiles, THREAD_ID_RE } from './thread-store.js';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'thread-store-'));
}

describe('ThreadStore — 기본', () => {
  test('create/get/addTurns 라운드트립, ID 형식', () => {
    const dir = tmp();
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), autoSaveMs: 0 });
    const t = s.create('strategist', 'consult_expert');
    assert.match(t.thread_id, THREAD_ID_RE);
    s.addTurns(t.thread_id, [
      { role: 'user', content: '질문', timestamp: new Date().toISOString() },
      { role: 'assistant', content: '답', expert: 'strategist', model: 'gpt-5.6-terra', timestamp: new Date().toISOString() },
    ]);
    const got = s.get(t.thread_id);
    assert.ok(got);
    assert.equal(got.turns.length, 2);
    assert.equal(got.turns[1].expert, 'strategist');
    assert.equal(s.get('t_nope_000000'), null);
  });

  test('TTL이 지나면 사라진다', async () => {
    const dir = tmp();
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), ttlMs: 10, autoSaveMs: 0 });
    const t = s.create('momus', 'consult_expert');
    await sleep(25);
    assert.equal(s.get(t.thread_id), null);
  });

  test('maxThreads 초과 시 가장 오래된 스레드 제거', () => {
    const dir = tmp();
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), maxThreads: 2, autoSaveMs: 0 });
    const a = s.create('a', 't');
    s.addTurns(a.thread_id, [{ role: 'user', content: 'x', timestamp: '2026-01-01T00:00:00.000Z' }]);
    // updated_at을 과거로 강제
    (s.get(a.thread_id) as { updated_at: string }).updated_at = '2026-01-01T00:00:00.000Z';
    s.create('b', 't');
    s.create('c', 't');
    assert.equal(s.get(a.thread_id), null);
    assert.equal(s.stats().threads, 2);
  });
});

describe('ThreadStore — 히스토리 블록', () => {
  test('예산을 넘으면 오래된 턴을 생략하고 최신 턴을 시간순으로 제시', () => {
    const dir = tmp();
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), autoSaveMs: 0 });
    const t = s.create('strategist', 'consult_expert');
    for (let i = 1; i <= 5; i++) {
      s.addTurns(t.thread_id, [{ role: 'assistant', content: `턴${i} ` + 'x'.repeat(3000), expert: 'strategist', timestamp: new Date().toISOString() }]);
    }
    const block = s.buildHistoryBlock(t.thread_id, dir, 7000);
    assert.ok(block.includes('턴4'));
    assert.ok(block.includes('턴5'));
    assert.ok(!block.includes('턴3'));
    assert.ok(block.indexOf('턴4') < block.indexOf('턴5'), '시간순');
    assert.ok(block.includes('오래된 3턴 생략'));
    assert.ok(block.startsWith('[이전 대화 — thread '));
    assert.ok(block.trimEnd().endsWith('답하세요.'));
  });

  test('빈 스레드/없는 스레드는 빈 문자열', () => {
    const dir = tmp();
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), autoSaveMs: 0 });
    const t = s.create('a', 't');
    assert.equal(s.buildHistoryBlock(t.thread_id, dir), '');
    assert.equal(s.buildHistoryBlock('t_x_000000', dir), '');
  });

  test('user 턴이 참조한 파일이 바뀌면 [변경됨]을 표시한다', async () => {
    const dir = tmp();
    const file = join(dir, 'src', 'a.ts');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(file, 'export const a = 1;\n');

    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), autoSaveMs: 0 });
    const t = s.create('codereview', 'consult_expert');
    const prompt = 'src/a.ts를 리뷰해줘';
    const snap = snapshotReferencedFiles(prompt, dir);
    assert.deepEqual(snap.files, ['src/a.ts']);
    s.addTurns(t.thread_id, [{ role: 'user', content: prompt, ...snap, timestamp: new Date().toISOString() }]);

    assert.ok(!s.buildHistoryBlock(t.thread_id, dir).includes('[변경됨'), '미수정이면 표시 없음');

    await sleep(15);
    writeFileSync(file, 'export const a = 2; // changed\n');
    const block = s.buildHistoryBlock(t.thread_id, dir);
    assert.ok(block.includes('[변경됨: src/a.ts]'), block);
    assert.ok(block.includes('이전 참조 파일 변경: src/a.ts'));
  });
});

describe('ThreadStore — 파일 지문', () => {
  test('디렉터리 없는 파일명(README.md 류)도 지문을 남긴다 (E2E에서 놓쳤던 케이스)', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'probe.md'), '# v1\n');
    const s = createThreadStore({ dataFile: join(dir, 'threads.json'), autoSaveMs: 0 });
    const t = s.create('strategist', 'consult_expert');
    const prompt = 'probe.md 파일을 읽고 요약해줘';
    const snap = snapshotReferencedFiles(prompt, dir);
    assert.deepEqual(snap.files, ['probe.md']);
    s.addTurns(t.thread_id, [{ role: 'user', content: prompt, ...snap, timestamp: new Date().toISOString() }]);
    await sleep(15);
    writeFileSync(join(dir, 'probe.md'), '# v2 changed\n');
    assert.ok(s.buildHistoryBlock(t.thread_id, dir).includes('[변경됨: probe.md]'));
  });

  test('존재하지 않는 토큰(v2.5.1, e.g.)은 지문에 들어가지 않는다', () => {
    const dir = tmp();
    const snap = snapshotReferencedFiles('버전 v2.5.1 이고 e.g. node.js 처럼', dir);
    assert.deepEqual(snap.files, []);
  });
});

describe('ThreadStore — 영속', () => {
  test('shutdown 후 새 인스턴스가 같은 파일에서 복원한다', () => {
    const dir = tmp();
    const dataFile = join(dir, 'threads.json');
    const s1 = createThreadStore({ dataFile, autoSaveMs: 0 });
    const t = s1.create('strategist', 'consult_expert');
    s1.addTurns(t.thread_id, [{ role: 'user', content: '질문', timestamp: new Date().toISOString() }]);
    s1.shutdown();
    assert.ok(existsSync(dataFile));
    assert.ok(readFileSync(dataFile, 'utf-8').includes(t.thread_id));

    const s2 = createThreadStore({ dataFile, autoSaveMs: 0 });
    const got = s2.get(t.thread_id);
    assert.ok(got);
    assert.equal(got.turns[0].content, '질문');
  });
});
