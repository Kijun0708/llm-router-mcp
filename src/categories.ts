// src/categories.ts

import { Category } from './types.js';
import { DEFAULT_MODEL_IDS } from './model-defaults.js';

// model은 표시용이다(category-task는 전문가 라우팅만 쓴다). 하드코딩하면 세대 전환 때
// 죽은 슬러그가 남으므로(예전 gemini-3.1-pro-preview) 기본 전문가의 모델을 따라간다.

export const categories: Record<string, Category> = {
  visual: {
    id: 'visual',
    defaultExpert: 'frontend',
    model: DEFAULT_MODEL_IDS.frontend,
    temperature: 0.7,
    description: 'UI/UX, 디자인, 프론트엔드 작업',
    promptAppend: '사용자 경험과 시각적 아름다움을 최우선으로 고려하세요.'
  },

  'business-logic': {
    id: 'business-logic',
    defaultExpert: 'strategist',
    model: DEFAULT_MODEL_IDS.strategist,
    temperature: 0.1,
    description: '백엔드 로직, 아키텍처, 전략적 결정',
    promptAppend: '확장성, 유지보수성, 성능을 고려한 설계를 제시하세요.'
  },

  research: {
    id: 'research',
    defaultExpert: 'strategist',
    model: DEFAULT_MODEL_IDS.strategist,
    temperature: 0.1,
    description: '조사, 분석, 문서 탐색',
    promptAppend: '근거를 명확히 제시하고 출처를 밝히세요.'
  },

  quick: {
    id: 'quick',
    defaultExpert: 'momus',
    model: DEFAULT_MODEL_IDS.momus,
    temperature: 0.1,
    description: '빠른 판단, 간단한 질문',
    promptAppend: '최대한 빠르고 간결하게 답변하세요.'
  },

  review: {
    id: 'review',
    defaultExpert: 'codereview',
    model: DEFAULT_MODEL_IDS.codereview,
    temperature: 0.1,
    description: '코드 리뷰, 버그 탐지, 품질 검사',
    promptAppend: '심각도 순으로 문제를 정리하고 구체적 개선안을 제시하세요.'
  },

  documentation: {
    id: 'documentation',
    defaultExpert: 'strategist',
    model: DEFAULT_MODEL_IDS.strategist,
    temperature: 0.2,
    description: '문서 작성, README, API 문서화',
    promptAppend: '명확하고 구조화된 문서를 작성하세요.'
  }
};

export type CategoryId = keyof typeof categories;
