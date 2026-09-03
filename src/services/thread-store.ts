// src/services/thread-store.ts
//
// continuation_id 스레드 (zen-mcp-server의 conversation_memory 패턴).
//
// 전문가 호출은 원래 독립 단발이었다. 리뷰 → 수정 → 재리뷰, 토론 라운드처럼 이전 답을
// 이어받아야 하는 흐름에서는 호출자가 전체 맥락을 프롬프트에 다시 실어야 했다.
// 이제 모든 전문가 응답에 thread_id가 붙고, 후속 호출이 continuation_id로 그 ID를
// 넘기면 이전 턴이 "[이전 대화]" 블록으로 프롬프트 앞에 재구성된다.
//
// 설계:
//  - in-memory + JSON 영속 (.llm-router-data/threads.json, background-manager와 같은
//    5초 autosave 패턴). 서버 재시작 후에도 이어진다.
//  - TTL 3시간. 스레드 수/턴 수 상한.
//  - 토큰 예산: 최신 턴부터 역순으로 모으다 상한을 넘으면 중단 → 시간순으로 뒤집어 제시.
//  - 파일 지문: user 턴이 참조한 파일의 mtime:size를 기록해, 그 뒤 파일이 바뀌었으면
//    "[변경됨: 경로]"를 표시한다. 응답 캐시가 파일 지문으로 stale을 막듯, 스레드도
//    "고치기 전 코드 기준의 옛 답"이 조용히 재사용되지 않게 한다.
//  - session-memory.ts(전역 50개 리스트, 모든 상담에 무조건 주입)와는 성격이 달라
//    합치지 않는다.

import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { extractReferencedFiles } from '../utils/cache.js';
import { logger } from '../utils/logger.js';

export interface ThreadTurn {
  role: 'user' | 'assistant';
  content: string;
  /** assistant 턴: 실제 응답한 전문가 */
  expert?: string;
  /** assistant 턴: 실제 슬러그 */
  model?: string;
  /** user 턴: 참조한 파일(워크스페이스 상대경로) */
  files?: string[];
  /** files 각각의 `${mtimeMs}:${size}` */
  fileStamps?: Record<string, string>;
  timestamp: string;
}

export interface ThreadContext {
  thread_id: string;
  parent_thread_id?: string;
  /** 최초 전문가 */
  expert_id: string;
  /** 만든 툴 이름 */
  tool: string;
  turns: ThreadTurn[];
  created_at: string;
  updated_at: string;
}

export interface ThreadStoreOptions {
  dataFile?: string;
  ttlMs?: number;
  maxThreads?: number;
  maxTurns?: number;
  autoSaveMs?: number;
}

export const THREAD_TTL_MS = 3 * 60 * 60 * 1000;
export const THREAD_MAX_TURNS = 40;
export const THREAD_MAX_THREADS = 200;
/** 턴 하나를 저장할 때 자르는 상한. */
export const THREAD_TURN_MAX_CHARS = 12_000;
/** 히스토리 블록 기본 예산(문자). agy argv 24K 상한과 토큰 비용을 고려한 값. */
export const THREAD_HISTORY_MAX_CHARS = Number(process.env.THREAD_HISTORY_MAX_CHARS) || 20_000;

export const THREAD_ID_RE = /^t_[a-z0-9]+_[a-z0-9]{6}$/;

function newThreadId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…[잘림 ${text.length - max}자]` : text;
}

function stampOf(abs: string): string {
  try {
    const st = statSync(abs);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** 텍스트에서 참조된 파일과 현재 지문을 뽑는다 (cache.ts의 추출기 재사용). */
export function snapshotReferencedFiles(text: string, cwd: string): { files: string[]; fileStamps: Record<string, string> } {
  const abs = extractReferencedFiles(text, cwd);
  const files: string[] = [];
  const fileStamps: Record<string, string> = {};
  for (const a of abs) {
    const rel = relative(cwd, a).replace(/\\/g, '/');
    files.push(rel);
    fileStamps[rel] = stampOf(a);
  }
  return { files, fileStamps };
}

export interface ThreadStore {
  create(expertId: string, tool: string, parentId?: string): ThreadContext;
  get(id: string): ThreadContext | null;
  addTurns(id: string, turns: ThreadTurn[]): void;
  /** 이전 대화 블록. 없으면 ''. */
  buildHistoryBlock(id: string, cwd: string, maxChars?: number): string;
  stats(): { threads: number; turns: number; dataFile: string };
  shutdown(): void;
}

export function createThreadStore(opts: ThreadStoreOptions = {}): ThreadStore {
  const dataFile = opts.dataFile ?? join(process.cwd(), '.llm-router-data', 'threads.json');
  const ttlMs = opts.ttlMs ?? THREAD_TTL_MS;
  const maxThreads = opts.maxThreads ?? THREAD_MAX_THREADS;
  const maxTurns = opts.maxTurns ?? THREAD_MAX_TURNS;
  const autoSaveMs = opts.autoSaveMs ?? 5000;

  const threads = new Map<string, ThreadContext>();
  let dirty = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  function isExpired(t: ThreadContext, now = Date.now()): boolean {
    return now - Date.parse(t.updated_at) > ttlMs;
  }

  function load(): void {
    if (!existsSync(dataFile)) return;
    try {
      const raw = JSON.parse(readFileSync(dataFile, 'utf-8')) as { threads?: ThreadContext[] };
      let dropped = 0;
      for (const t of raw.threads ?? []) {
        if (!t?.thread_id || !Array.isArray(t.turns)) continue;
        if (isExpired(t)) { dropped++; continue; }
        threads.set(t.thread_id, t);
      }
      logger.debug({ dataFile, loaded: threads.size, dropped }, 'Thread store loaded');
    } catch (err) {
      logger.warn({ dataFile, err: (err as Error).message }, 'Thread store load failed, starting empty');
    }
  }

  function save(): void {
    if (!dirty) return;
    try {
      mkdirSync(dirname(dataFile), { recursive: true });
      writeFileSync(dataFile, JSON.stringify({ savedAt: new Date().toISOString(), threads: [...threads.values()] }), 'utf-8');
      dirty = false;
    } catch (err) {
      logger.warn({ dataFile, err: (err as Error).message }, 'Thread store save failed');
    }
  }

  function markDirty(): void {
    dirty = true;
    if (!timer && autoSaveMs > 0) {
      timer = setInterval(save, autoSaveMs);
      timer.unref?.();
    }
  }

  function evict(): void {
    const now = Date.now();
    for (const [id, t] of threads) {
      if (isExpired(t, now)) threads.delete(id);
    }
    if (threads.size > maxThreads) {
      const oldest = [...threads.values()].sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at));
      for (const t of oldest.slice(0, threads.size - maxThreads)) threads.delete(t.thread_id);
    }
  }

  load();

  return {
    create(expertId, tool, parentId) {
      evict();
      const now = new Date().toISOString();
      const t: ThreadContext = {
        thread_id: newThreadId(),
        parent_thread_id: parentId,
        expert_id: expertId,
        tool,
        turns: [],
        created_at: now,
        updated_at: now,
      };
      threads.set(t.thread_id, t);
      markDirty();
      return t;
    },

    get(id) {
      const t = threads.get(id);
      if (!t) return null;
      if (isExpired(t)) {
        threads.delete(id);
        markDirty();
        return null;
      }
      return t;
    },

    addTurns(id, turns) {
      const t = threads.get(id);
      if (!t) return;
      for (const turn of turns) {
        t.turns.push({ ...turn, content: clip(turn.content, THREAD_TURN_MAX_CHARS) });
      }
      if (t.turns.length > maxTurns) t.turns.splice(0, t.turns.length - maxTurns);
      t.updated_at = new Date().toISOString();
      markDirty();
      // 턴은 즉시 저장한다. Windows에서 프로세스가 강제 종료되면(SIGTERM 핸들러 미실행)
      // autosave 전 마지막 턴이 유실됐다 (2026-09-03 E2E: 6턴 중 4턴만 남음).
      save();
    },

    buildHistoryBlock(id, cwd, maxChars = THREAD_HISTORY_MAX_CHARS) {
      const t = this.get(id);
      if (!t || t.turns.length === 0) return '';

      // 최신 턴부터 역순으로 예산 안에 담고, 시간순으로 뒤집는다.
      const picked: ThreadTurn[] = [];
      let used = 0;
      for (let i = t.turns.length - 1; i >= 0; i--) {
        const turn = t.turns[i];
        if (used + turn.content.length > maxChars && picked.length > 0) break;
        picked.unshift(turn);
        used += turn.content.length;
      }
      const omitted = t.turns.length - picked.length;

      const changed = new Set<string>();
      const lines: string[] = [];
      for (const turn of picked) {
        const when = turn.timestamp.replace('T', ' ').slice(0, 16);
        if (turn.role === 'user') {
          lines.push(`### 사용자 (${when})`);
          lines.push(turn.content);
          const changedHere: string[] = [];
          for (const [rel, stamp] of Object.entries(turn.fileStamps ?? {})) {
            if (stampOf(join(cwd, rel)) !== stamp) { changedHere.push(rel); changed.add(rel); }
          }
          if (changedHere.length > 0) lines.push(`[변경됨: ${changedHere.join(', ')}]`);
        } else {
          lines.push(`### ${turn.expert ?? '전문가'}${turn.model ? ` / ${turn.model}` : ''} (${when})`);
          lines.push(turn.content);
        }
        lines.push('');
      }

      const head =
        `[이전 대화 — thread ${t.thread_id}, ${t.turns.length}턴` +
        (omitted > 0 ? `, 오래된 ${omitted}턴 생략` : '') +
        (changed.size > 0 ? `, 이전 참조 파일 변경: ${[...changed].join(', ')}` : '') +
        ']';
      const tail = '[이전 대화 끝] 위 이력을 바탕으로 아래 새 요청에 답하세요.' +
        (changed.size > 0 ? ' 변경된 파일은 다시 읽고 이전 답을 그대로 반복하지 마세요.' : '');
      return [head, '', ...lines, tail].join('\n');
    },

    stats() {
      evict();
      let turns = 0;
      for (const t of threads.values()) turns += t.turns.length;
      return { threads: threads.size, turns, dataFile };
    },

    shutdown() {
      if (timer) { clearInterval(timer); timer = null; }
      save();
    },
  };
}

/** 싱글톤. 테스트는 createThreadStore로 독립 인스턴스를 만든다. */
export const threadStore: ThreadStore = createThreadStore();
