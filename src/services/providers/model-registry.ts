// src/services/providers/model-registry.ts
//
// 모델 → (프로바이더, 타임아웃, 동시성) 단일 레지스트리.
//
// 왜 문자열 추론을 버렸나:
//   agy(Antigravity CLI) 하나가 Gemini · Claude를 함께 서빙한다.
//   즉 "claude-opus-5-5-high"라는 이름만 보고 프로바이더를 정할 수 없다.
//   (agy로 갈 수도, claude CLI로 갈 수도 있다.)
//   따라서 모델→프로바이더는 추론이 아니라 이 표에 등록된 사실이다.
//
// 2026-12-11 `agy models`(1.5.29) / `~/.codex/models_cache.json`(codex 0.177.1) /
// `claude --help`(2.1.339) 실측 기준.

export type ProviderId = 'codex' | 'agy' | 'claude';
export type ModelFamily = 'gpt' | 'gemini' | 'claude' | 'oss';
export type BillingProvider = 'openai' | 'anthropic' | 'google';

export interface ModelSpec {
  /** --model 에 그대로 넘기는 슬러그. */
  id: string;
  provider: ProviderId;
  family: ModelFamily;
  label: string;
  timeoutMs: number;
  /** 이 모델 단위 동시 실행 상한. */
  concurrency: number;
  /**
   * true면 폴백 체인 꼬리로는 절대 선택되지 않는다.
   * 명시적으로 요청된 체인의 0번 스텝일 때만 사용 가능.
   * 한도가 작고 비싼 모델(Claude 계열)을 실수로 태우지 않기 위한 장치.
   */
  scarce?: boolean;
  /** quota 소진 시 차단 기간. 미지정 시 DEFAULT_QUOTA_BLOCK_MS. */
  quotaBlockMs?: number;
}

export const DEFAULT_QUOTA_BLOCK_MS = 90 * 60 * 1000; // 90분 — agy quota reset 관찰값

const MINUTE = 60 * 1000;

function spec(s: ModelSpec): ModelSpec {
  return s;
}

/**
 * 등록된 모든 모델.
 *
 * 타임아웃 근거(실측): agy는 단순 파일 읽기 1건에 147초가 걸린다. 이전 substring
 * 사다리는 gpt-oss-120b-medium을 60초, claude-opus-4-6-thinking을 3분으로 떨궈
 * 사실상 항상 타임아웃이었다.
 */
export const MODELS: Record<string, ModelSpec> = {
  // ── codex (OpenAI Codex CLI) ─────────────────────────────────────────────
  //
  // 2026-12-11 models_cache 실측 (codex 0.177.1). priority 순:
  //   1 gpt-6.2-sol   "Fast, go-to model for coding and everyday work" — 500K(최대 872K)
  //   2 gpt-6.2-astra "Our most capable model for complex coding and professional work" — 272K
  //   3 gpt-6.1-terra "Efficient model that excels at visual understanding and computer use" — 500K
  //   5 gpt-6.1-sol   "Previous generation model ..." — 500K
  // 전부 이미지 입력, reasoning effort low~ultra 지원.
  // gpt-6.2-astra는 2026-11-17 공개. API 단가가 sol의 4배($8/$40)라 기본값으로 두지 않는다.
  'gpt-6.2-sol': spec({
    id: 'gpt-6.2-sol',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-6.2 Sol (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),
  'gpt-6.2-astra': spec({
    id: 'gpt-6.2-astra',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-6.2 Astra (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 2,
  }),
  'gpt-6.1-terra': spec({
    id: 'gpt-6.1-terra',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-6.1 Terra (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),
  'gpt-6.1-sol': spec({
    id: 'gpt-6.1-sol',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-6.1 Sol (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),

  // GPT-5.6 세대 (2026-09-03 등록). 2026-12-11 models_cache에서 sol/terra는 hide,
  // luna만 list로 남았지만 셋 다 아직 제공된다. 비교용으로 유지. 272K 컨텍스트.
  'gpt-5.6-sol': spec({
    id: 'gpt-5.6-sol',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-5.6 Sol (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),
  'gpt-5.6-terra': spec({
    id: 'gpt-5.6-terra',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-5.6 Terra (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),
  'gpt-5.6-luna': spec({
    id: 'gpt-5.6-luna',
    provider: 'codex',
    family: 'gpt',
    label: 'GPT-5.6 Luna (Codex)',
    timeoutMs: 20 * MINUTE,
    concurrency: 3,
  }),

  // ── agy (Antigravity CLI) — Gemini 4 ─────────────────────────────────────
  //
  // agy 1.5.29 `agy models` 실측 (2026-12-11). Gemini 3.x(3.1 Pro, 3.6/3.7/3.8 Flash)는
  // 개인 요금제에서 전부 퇴역해 `invalid model selection`으로 거부된다 → 제거했다.
  // 공식 문서(antigravity.google/docs/models) 기준 역할:
  //   - Carbon:   "Reasoning model". 가장 깊다 (3.1 Pro 자리). low/medium/high.
  //   - Neon:     새 대화의 기본 모델. 512K 컨텍스트. low/medium/high/xhigh.
  //   - Hydrogen: 전 요금제 제공, Orchestrator의 기본 실행기. 가장 빠르고 싸다고 알려짐.
  //               low/medium/high/xhigh.
  // Carbon/Neon/Hydrogen 모두 같은 "Gemini Models" 쿼터 풀을 쓴다.
  //
  // 타임아웃 (2026-12-11 벤치 model-chain.ts 버그 찾기, 6개 병렬 실행 실측):
  //   neon-medium 138초(진짜 버그 3건) / neon-high 247초(5건) / carbon-high 558초(6건, 가장 깊음)
  //   / hydrogen-medium 68초(0건 — 기본값 탈락).
  //   carbon-high는 15분의 62%라 20분, xhigh는 사고량이 가장 많아 20분, 나머지 medium/high 15분.
  //   concurrency 8은 기본값 모델(neon-medium)과 빠른 계열에만 준다.
  //
  // Orchestrator(Neon/Carbon/Argon)는 등록하지 않는다: 플래너+실행기 2모델 구성이라
  // --effort가 적용되지 않고, 1회성 print 호출에 계획 단계 오버헤드만 더한다.
  'gemini-4-carbon-high': spec({
    id: 'gemini-4-carbon-high',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Carbon (High)',
    timeoutMs: 20 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-carbon-medium': spec({
    id: 'gemini-4-carbon-medium',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Carbon (Medium)',
    timeoutMs: 15 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-carbon-low': spec({
    id: 'gemini-4-carbon-low',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Carbon (Low)',
    timeoutMs: 10 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-neon-xhigh': spec({
    id: 'gemini-4-neon-xhigh',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Neon (XHigh)',
    timeoutMs: 20 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-neon-high': spec({
    id: 'gemini-4-neon-high',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Neon (High)',
    timeoutMs: 15 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-neon-medium': spec({
    id: 'gemini-4-neon-medium',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Neon (Medium)',
    timeoutMs: 15 * MINUTE,
    concurrency: 8,
  }),
  'gemini-4-neon-low': spec({
    id: 'gemini-4-neon-low',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Neon (Low)',
    timeoutMs: 10 * MINUTE,
    concurrency: 8,
  }),
  'gemini-4-hydrogen-xhigh': spec({
    id: 'gemini-4-hydrogen-xhigh',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Hydrogen (XHigh)',
    timeoutMs: 20 * MINUTE,
    concurrency: 6,
  }),
  'gemini-4-hydrogen-high': spec({
    id: 'gemini-4-hydrogen-high',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Hydrogen (High)',
    timeoutMs: 15 * MINUTE,
    concurrency: 8,
  }),
  'gemini-4-hydrogen-medium': spec({
    id: 'gemini-4-hydrogen-medium',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Hydrogen (Medium)',
    timeoutMs: 15 * MINUTE,
    concurrency: 8,
  }),
  'gemini-4-hydrogen-low': spec({
    id: 'gemini-4-hydrogen-low',
    provider: 'agy',
    family: 'gemini',
    label: 'Gemini 4 Hydrogen (Low)',
    timeoutMs: 10 * MINUTE,
    concurrency: 10,
  }),

  // ── agy — Claude 5.5 (별도 "Claude and GPT models" 쿼터 풀. 한도가 작아 scarce) ─
  // agy 1.5.29에서 Claude 4.6과 GPT-OSS는 사라졌다. -low는 등록하지 않는다
  // (effort -low는 쓰지 않는다는 정책, CLAUDE.md "모델 선택 근거").
  'claude-opus-5-5-high': spec({
    id: 'claude-opus-5-5-high',
    provider: 'agy',
    family: 'claude',
    label: 'Claude Opus 5.5 (High) via agy',
    timeoutMs: 15 * MINUTE,
    concurrency: 1,
    scarce: true,
  }),
  'claude-opus-5-5-medium': spec({
    id: 'claude-opus-5-5-medium',
    provider: 'agy',
    family: 'claude',
    label: 'Claude Opus 5.5 (Medium) via agy',
    timeoutMs: 15 * MINUTE,
    concurrency: 1,
    scarce: true,
  }),
  'claude-sonnet-5-5-high': spec({
    id: 'claude-sonnet-5-5-high',
    provider: 'agy',
    family: 'claude',
    label: 'Claude Sonnet 5.5 (High) via agy',
    timeoutMs: 10 * MINUTE,
    concurrency: 2,
    scarce: true,
  }),
  'claude-sonnet-5-5-medium': spec({
    id: 'claude-sonnet-5-5-medium',
    provider: 'agy',
    family: 'claude',
    label: 'Claude Sonnet 5.5 (Medium) via agy',
    timeoutMs: 10 * MINUTE,
    concurrency: 2,
    scarce: true,
  }),

  // ── claude (Claude Code CLI, `claude -p`) ────────────────────────────────
  // 사용자 본인의 Claude 구독 한도를 소모한다. 이 MCP의 존재 이유(타 벤더 오프로드)와
  // 상충하므로 반드시 scarce — 명시 요청 시에만 도달 가능.
  opus: spec({
    id: 'opus',
    provider: 'claude',
    family: 'claude',
    label: 'Claude Opus (claude -p)',
    timeoutMs: 5 * MINUTE,
    concurrency: 2,
    scarce: true,
  }),
  sonnet: spec({
    id: 'sonnet',
    provider: 'claude',
    family: 'claude',
    label: 'Claude Sonnet (claude -p)',
    timeoutMs: 5 * MINUTE,
    concurrency: 3,
    scarce: true,
  }),
};

/**
 * family → 과금/집계용 프로바이더 라벨.
 * cost-tracking / HUD / 대시보드가 쓰는 기존 스키마('openai'|'anthropic'|'google')를
 * 유지하기 위해 경계에서만 매핑한다. 저장된 JSON 형식은 건드리지 않는다.
 */
export const FAMILY_TO_BILLING_PROVIDER: Record<ModelFamily, BillingProvider> = {
  gpt: 'openai',
  oss: 'openai',
  claude: 'anthropic',
  gemini: 'google',
};

export function isKnownModel(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODELS, id);
}

/** 미등록 모델이면 유효 목록과 함께 throw — 조용한 오작동보다 낫다. */
export function getModel(id: string): ModelSpec {
  const found = MODELS[id];
  if (!found) {
    throw new Error(
      `Unknown model "${id}". Registered models: ${Object.keys(MODELS).join(', ')}`
    );
  }
  return found;
}

export function timeoutFor(id: string): number {
  return getModel(id).timeoutMs;
}

export function familyOf(id: string): ModelFamily {
  return getModel(id).family;
}

export function providerOf(id: string): ProviderId {
  return getModel(id).provider;
}

export function concurrencyFor(id: string): number {
  return getModel(id).concurrency;
}

export function quotaBlockMsFor(id: string): number {
  return MODELS[id]?.quotaBlockMs ?? DEFAULT_QUOTA_BLOCK_MS;
}

export function isScarce(id: string): boolean {
  return MODELS[id]?.scarce === true;
}

export function listModels(provider?: ProviderId): ModelSpec[] {
  const all = Object.values(MODELS);
  return provider ? all.filter(m => m.provider === provider) : all;
}

/**
 * 미등록 모델에도 안전한 과금 프로바이더 추정.
 * 대시보드/HUD처럼 "모르면 그냥 뭔가 찍어야 하는" 경계에서만 쓴다.
 */
export function billingProviderOf(id: string): BillingProvider {
  const known = MODELS[id];
  if (known) return FAMILY_TO_BILLING_PROVIDER[known.family];
  // 레지스트리 밖의 이름(과거 로그, 사용자 지정 등)에 대한 최선 추정
  const lower = id.toLowerCase();
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku')) {
    return 'anthropic';
  }
  if (lower.includes('gemini')) return 'google';
  return 'openai';
}
