// src/services/providers/agy-session.ts
//
// agy 지속 세션 파일럿 (`--input-format stream-json`). 기본 OFF (AGY_PERSISTENT_SESSION=true).
//
// 원칙 충돌을 인정한다: CLAUDE.md의 "프로바이더는 CLI 1회 실행만 한다"는 그대로 두고,
// 세션은 AgyCliProvider 밖의 이 모듈이 담당한다. 진입은 cliproxy-client.callExpert가
// 플래그 ON + sessionKey 가 있을 때만 분기하며, 세션이 어떤 이유로든 실패하면 기존
// 1회 실행 경로로 폴백한다. 체인 순회·재시도·폴백 전문가는 건드리지 않는다.
//
// 2026-09-03 agy 1.1.24 실측 (fixtures/agy-stream-1.1.24.ndjson):
//  - `-p` 불필요. stdin에 {"event":"user","message":{"content":…}} 한 줄 = 한 턴.
//  - 이벤트: init(세션당 1회) / step_update / result(턴당 1회, num_turns 누적).
//  - result.result 는 AgyEnvelope와 같은 필드 → classifyAgy 재사용.
//  - 두 번째 턴이 첫 턴을 기억한다. stdin을 닫으면 현재 턴 후 exit 0.

import { config } from '../../config.js';
import { logger } from '../../utils/logger.js';
import { spawnCliSession, type CliSessionHandle } from './cli-spawner.js';
import { classifyAgy } from './agy-parse.js';
import { parseAgyStreamLine, encodeAgyUserTurn } from './agy-stream-parse.js';
import { getSemaphore } from './concurrency.js';
import { MODELS } from './model-registry.js';
import { CliProviderError, type CliCallResult, type SandboxMode } from './types.js';

export interface AgySessionOptions {
  model: string;
  sandbox: SandboxMode;
  workspaceDir?: string;
  addDirs?: string[];
  /** 마지막 result 이후 이 시간 동안 send가 없으면 세션을 닫는다. */
  idleTimeoutMs?: number;
  /** 이 턴 수에 도달하면 풀이 새 세션을 만든다. */
  maxTurns?: number;
  /** 한 턴의 최대 대기. 초과 시 세션을 죽이고 timeout으로 reject. */
  turnTimeoutMs: number;
}

export interface AgySessionDeps {
  spawn?: typeof spawnCliSession;
  cliPath?: string;
}

export const SESSION_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
export const SESSION_MAX_TURNS = 10;

/** buildAgyArgs와 공유하는 부분(--model, 권한, 샌드박스, --add-dir)에 세션 모드 플래그. */
export function buildAgySessionArgs(opts: AgySessionOptions): string[] {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--model', opts.model,
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
  ];
  if (opts.sandbox === 'read-only') args.push('--sandbox');
  const dirs = new Set<string>();
  if (opts.workspaceDir) dirs.add(opts.workspaceDir);
  for (const d of opts.addDirs ?? []) dirs.add(d);
  for (const d of dirs) args.push('--add-dir', d);
  // --effort는 넘기지 않는다 (슬러그에 박힌 effort와 충돌해 거부됨).
  return args;
}

interface PendingTurn {
  resolve: (r: CliCallResult) => void;
  reject: (e: Error) => void;
  startedAt: number;
  timer: NodeJS.Timeout;
}

export class AgySession {
  readonly key: string;
  conversationId?: string;
  turns = 0;
  private handle: CliSessionHandle;
  private pending: PendingTurn | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private stderrTail = '';
  private exitCode: number | null | undefined = undefined;

  constructor(key: string, private readonly opts: AgySessionOptions, deps: AgySessionDeps = {}) {
    this.key = key;
    const spawnFn = deps.spawn ?? spawnCliSession;
    this.handle = spawnFn(deps.cliPath ?? config.cli.agyPath, buildAgySessionArgs(opts), {
      env: { TZ: 'UTC' },
      shell: false,
      cwd: opts.workspaceDir,
      label: `agy-session(${opts.model})`,
    });
    this.handle.onLine(line => this.onLine(line));
    this.handle.onExit((code, stderrTail) => {
      this.exitCode = code;
      this.stderrTail = stderrTail;
      this.closed = true;
      this.failPending(new CliProviderError('network', 'agy', opts.model,
        `agy 세션 프로세스가 종료됐습니다 (exit ${code ?? '?'}). ${stderrTail.slice(-300)}`));
    });
    logger.info({ key, model: opts.model, pid: this.handle.pid }, 'agy session started');
  }

  get alive(): boolean {
    return !this.closed && this.handle.alive;
  }

  get exhausted(): boolean {
    return this.turns >= (this.opts.maxTurns ?? SESSION_MAX_TURNS);
  }

  /** 한 턴. 같은 세션의 send는 직렬화된다. */
  send(prompt: string): Promise<CliCallResult> {
    const run = () => this.sendNow(prompt);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async sendNow(prompt: string): Promise<CliCallResult> {
    if (!this.alive) {
      throw new CliProviderError('network', 'agy', this.opts.model, 'agy 세션이 이미 닫혔습니다.');
    }
    this.clearIdle();

    // model-chain.ts와 같은 순서: 좁은 자원(모델) → 넓은 자원(프로바이더).
    const modelSem = getSemaphore(`agy:${this.opts.model}`, MODELS[this.opts.model]?.concurrency ?? 1);
    const providerSem = getSemaphore('agy', config.concurrency.byProvider.agy);
    await modelSem.acquire();
    try {
      await providerSem.acquire();
    } catch (err) {
      modelSem.release();
      throw err;
    }

    try {
      return await new Promise<CliCallResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.failPending(new CliProviderError('timeout', 'agy', this.opts.model,
            `agy 세션 턴이 ${Math.round(this.opts.turnTimeoutMs / 1000)}초 안에 끝나지 않았습니다.`));
          this.close();
        }, this.opts.turnTimeoutMs);
        timer.unref?.();
        this.pending = { resolve, reject, startedAt: Date.now(), timer };
        if (!this.handle.write(encodeAgyUserTurn(prompt))) {
          this.failPending(new CliProviderError('network', 'agy', this.opts.model, 'agy 세션 stdin 쓰기 실패'));
        }
      });
    } finally {
      providerSem.release();
      modelSem.release();
    }
  }

  private onLine(line: string): void {
    const ev = parseAgyStreamLine(line);
    if (!ev) return;
    if (ev.type === 'init') {
      this.conversationId = ev.conversationId;
      return;
    }
    if (ev.type !== 'result' || !this.pending) return;

    const p = this.pending;
    this.pending = null;
    clearTimeout(p.timer);
    this.turns++;

    const outcome = classifyAgy(ev.envelope, '', this.exitCode ?? 0, this.stderrTail);
    if (!outcome.ok) {
      // 실패한 세션은 재사용하지 않는다 — quota/auth 등은 1회 실행 경로가 정책대로 처리한다.
      this.close();
      p.reject(new CliProviderError(outcome.kind, 'agy', this.opts.model, outcome.message, line));
      return;
    }
    this.armIdle();
    p.resolve({
      content: outcome.content,
      rawOutput: line,
      provider: 'agy',
      model: this.opts.model,
      usage: outcome.usage,
      durationMs: Date.now() - p.startedAt,
      structured: outcome.structured,
    });
  }

  private failPending(err: Error): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  private armIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      logger.info({ key: this.key, turns: this.turns }, 'agy session idle, closing');
      this.close();
    }, this.opts.idleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  /** stdin을 닫아 정상 종료시키고, 5초 안에 안 죽으면 kill. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdle();
    this.failPending(new CliProviderError('network', 'agy', this.opts.model, 'agy 세션이 닫혔습니다.'));
    this.handle.end();
    const t = setTimeout(() => { if (this.handle.alive) this.handle.kill(); }, 5000);
    t.unref?.();
  }
}

export class AgySessionPool {
  private sessions = new Map<string, AgySession>();

  constructor(private readonly deps: AgySessionDeps = {}) {}

  /** key 기준 재사용. 없거나 죽었거나 maxTurns에 도달했으면 새로 만든다. */
  acquire(key: string, opts: AgySessionOptions): AgySession {
    const existing = this.sessions.get(key);
    if (existing && existing.alive && !existing.exhausted) return existing;
    if (existing) {
      existing.close();
      this.sessions.delete(key);
    }
    const s = new AgySession(key, opts, this.deps);
    this.sessions.set(key, s);
    return s;
  }

  closeByPrefix(prefix: string): number {
    let n = 0;
    for (const [key, s] of this.sessions) {
      if (key.startsWith(prefix)) { s.close(); this.sessions.delete(key); n++; }
    }
    return n;
  }

  closeAll(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }

  snapshot(): Array<{ key: string; turns: number; alive: boolean; conversationId?: string }> {
    return [...this.sessions.values()].map(s => ({ key: s.key, turns: s.turns, alive: s.alive, conversationId: s.conversationId }));
  }
}

export const agySessionPool = new AgySessionPool();
