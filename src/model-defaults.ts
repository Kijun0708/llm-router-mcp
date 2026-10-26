// src/model-defaults.ts
//
// 전문가 18명의 런타임 기본값 (프로바이더 / 모델 / 권한).
//
// 정책:
//  - 기본 작업은 codex(GPT) + agy(Gemini)만 쓴다. Claude는 어떤 전문가의 기본값도 아니다.
//    consult_expert 등의 model 파라미터로 명시 요청할 때만 도달한다.
//  - implementer만 workspace-write. 나머지 17명은 read-only.
//    (이전에는 전원 workspace-write라 READ-ONLY 전문가도 파일을 고칠 수 있었다)
//  - 프로바이더별 기본 모델은 아래 상수 2개(CODEX_READ / GEMINI_READ)가 단일 소스다.
//    세대 전환 시 여기 한 줄만 바꾼다.

import type { ProviderId, SandboxMode } from './services/providers/index.js';

export interface ExpertRuntimeDefault {
  provider: ProviderId;
  model: string;
  sandbox: SandboxMode;
}

// GPT-6.1 Sol: models_cache prio 1 "Latest workhorse model for coding and everyday work".
// 2026-10-26 세대 전환 (이전: gpt-5.6-terra). gpt-5.6 계열은 레지스트리에 남아 있어
// consult_expert의 model 오버라이드로 여전히 쓸 수 있다.
const CODEX_READ: ExpertRuntimeDefault = {
  provider: 'codex',
  model: 'gpt-6.1-sol',
  sandbox: 'read-only',
};

// Gemini 3.8 Flash (Medium): 2026-09-03 결정으로 Gemini 전문가 7명 전원의 기본값.
// 이전의 "리뷰는 3.1 Pro, UI는 3.7 Flash" 분리는 폐기했다. 3.1 Pro와 3.x-high는
// 레지스트리에 남아 있어 consult_expert의 model 오버라이드로 여전히 쓸 수 있다.
const GEMINI_READ: ExpertRuntimeDefault = {
  provider: 'agy',
  model: 'gemini-3.8-flash-medium',
  sandbox: 'read-only',
};

export const EXPERT_RUNTIME_DEFAULTS = {
  // ── GPT (codex) ──────────────────────────────────────────────────────────
  strategist: { ...CODEX_READ },
  metis: { ...CODEX_READ },
  security: { ...CODEX_READ },
  tester: { ...CODEX_READ },
  data: { ...CODEX_READ },
  devops: { ...CODEX_READ },
  lsp_index_engineer: { ...CODEX_READ },
  codereview_gpt: { ...CODEX_READ },
  gpt_blank_1: { ...CODEX_READ },
  gpt_blank_2: { ...CODEX_READ },

  // 유일한 쓰기 권한 전문가
  implementer: { ...CODEX_READ, sandbox: 'workspace-write' },

  // ── Gemini (agy) ─────────────────────────────────────────────────────────
  codereview: { ...GEMINI_READ },
  momus: { ...GEMINI_READ },
  frontend: { ...GEMINI_READ },
  reality_checker: { ...GEMINI_READ },
  gemini_blank_1: { ...GEMINI_READ },
  gemini_blank_2: { ...GEMINI_READ },
  debate_moderator: { ...GEMINI_READ },
} as const satisfies Record<string, ExpertRuntimeDefault>;

export type ExpertId = keyof typeof EXPERT_RUNTIME_DEFAULTS;

export const EXPERT_IDS = Object.keys(EXPERT_RUNTIME_DEFAULTS) as ExpertId[];

/** 모델 문자열만 뽑은 맵. config.models 기본값으로 쓴다. */
export const DEFAULT_MODEL_IDS = Object.fromEntries(
  Object.entries(EXPERT_RUNTIME_DEFAULTS).map(([id, d]) => [id, d.model])
) as Record<ExpertId, string>;

/** 표시용 모델 계열 라벨. 스킬 문서/health 출력에서 쓴다. */
export const DEFAULT_MODEL_FAMILIES: Record<ExpertId, string> = {
  strategist: 'GPT',
  metis: 'GPT',
  security: 'GPT',
  tester: 'GPT',
  data: 'GPT',
  devops: 'GPT',
  lsp_index_engineer: 'GPT',
  codereview_gpt: 'GPT',
  gpt_blank_1: 'GPT',
  gpt_blank_2: 'GPT',
  implementer: 'GPT',
  codereview: 'Gemini Flash',
  frontend: 'Gemini Flash',
  momus: 'Gemini Flash',
  reality_checker: 'Gemini Flash',
  gemini_blank_1: 'Gemini Flash',
  debate_moderator: 'Gemini Flash',
  gemini_blank_2: 'Gemini Flash',
};
