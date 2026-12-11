// src/services/providers/model-registry.test.ts

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODELS,
  getModel,
  timeoutFor,
  familyOf,
  providerOf,
  isScarce,
  isKnownModel,
  listModels,
  billingProviderOf,
  quotaBlockMsFor,
  FAMILY_TO_BILLING_PROVIDER,
  DEFAULT_QUOTA_BLOCK_MS,
} from './model-registry.js';

describe('MODELS — agy models 실측 목록과 일치', () => {
  // 2026-12-11 `agy models` (1.5.29) 출력에 실제로 존재하는 슬러그.
  // Orchestrator 3종과 Claude -low는 의도적으로 등록하지 않는다 (model-registry.ts 주석).
  const AGY_LIVE_SLUGS = [
    'gemini-4-neon-xhigh',
    'gemini-4-neon-high',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'claude-opus-5-5-high',
    'claude-opus-5-5-medium',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-medium',
  ];

  test('등록된 agy 모델이 실측 목록의 부분집합이다', () => {
    for (const m of listModels('agy')) {
      assert.ok(
        AGY_LIVE_SLUGS.includes(m.id),
        `${m.id}는 agy가 제공하지 않는 슬러그다`
      );
    }
  });

  test('실측 목록의 모든 슬러그가 등록되어 있다', () => {
    for (const slug of AGY_LIVE_SLUGS) {
      assert.ok(isKnownModel(slug), `미등록 슬러그: ${slug}`);
    }
  });

  test('agy에 없는 carbon-xhigh는 등록되지 않았다 (Carbon은 low/medium/high뿐)', () => {
    assert.equal(isKnownModel('gemini-4-carbon-xhigh'), false);
  });

  test('죽은 슬러그(-preview)는 전부 제거됐다', () => {
    assert.equal(isKnownModel('gemini-3.1-pro-preview'), false);
    assert.equal(isKnownModel('gemini-3-flash-preview'), false);
  });

  test('agy 1.5.29에서 퇴역한 Gemini 3.x / Claude 4.6 / GPT-OSS는 등록되지 않았다', () => {
    for (const slug of [
      'gemini-3.5-flash-high', 'gemini-3.6-flash-high', 'gemini-3.7-flash-high',
      'gemini-3.8-flash-medium', 'gemini-3.8-flash-high', 'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
      'claude-opus-4-6-thinking', 'claude-sonnet-4-6', 'gpt-oss-120b-medium',
    ]) {
      assert.equal(isKnownModel(slug), false, slug);
    }
  });
});

describe('MODELS — codex models_cache 실측 목록과 일치', () => {
  // 2026-12-11 ~/.codex/models_cache.json (codex 0.177.1). gpt-5.6-sol/terra는
  // visibility=hide로 내려갔지만 캐시에 남아 있고 호출 가능하다.
  const CODEX_LIVE_SLUGS = [
    'gpt-6.2-sol',
    'gpt-6.2-astra',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
  ];

  test('등록된 codex 모델이 실측 목록의 부분집합이다', () => {
    for (const m of listModels('codex')) {
      assert.ok(CODEX_LIVE_SLUGS.includes(m.id), `${m.id}는 codex가 제공하지 않는 슬러그다`);
    }
  });

  test('GPT-6.2 Sol/Astra, 6.1 Sol/Terra, GPT-5.6 세 변형이 모두 등록되어 있다', () => {
    for (const slug of ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
      assert.ok(isKnownModel(slug), `미등록 슬러그: ${slug}`);
      assert.equal(providerOf(slug), 'codex');
    }
  });

  test('models_cache에서 사라진 gpt-5.5는 등록되지 않았다', () => {
    assert.equal(isKnownModel('gpt-5.5'), false);
  });
});

describe('타임아웃 — 이전 substring 사다리가 틀렸던 케이스', () => {
  test('agy의 claude-opus-5-5-high가 3분으로 떨어지지 않는다', () => {
    // 이전 substring 사다리: claude+opus → 180000ms. agy는 단순 작업도 147초가 걸린다.
    assert.ok(timeoutFor('claude-opus-5-5-high') >= 10 * 60 * 1000);
  });

  test('agy 모델의 최소 타임아웃이 실측 지연(147초)보다 충분히 크다', () => {
    for (const m of listModels('agy')) {
      assert.ok(
        m.timeoutMs >= 5 * 60 * 1000,
        `${m.id} 타임아웃 ${m.timeoutMs}ms는 실측 지연 대비 너무 짧다`
      );
    }
  });

  test('codex는 전부 20분', () => {
    for (const m of listModels('codex')) {
      assert.equal(m.timeoutMs, 20 * 60 * 1000, `${m.id}`);
    }
  });

  test('Gemini 4 medium 이상은 10분 이상 (3.8 세대 실측 6~7분, 5분으로 되돌리지 말 것)', () => {
    for (const m of listModels('agy')) {
      if (m.family === 'gemini' && !m.id.endsWith('-low')) {
        assert.ok(m.timeoutMs >= 10 * 60 * 1000, m.id);
      }
    }
  });
});

describe('scarce — Claude opt-in 가드', () => {
  test('claude 프로바이더의 모든 모델이 scarce다', () => {
    for (const m of listModels('claude')) {
      assert.equal(m.scarce, true, `${m.id}가 scarce가 아니다 — 사용자 한도가 샌다`);
    }
  });

  test('agy의 Claude 계열도 scarce다', () => {
    for (const m of listModels('agy').filter(m => m.family === 'claude')) {
      assert.equal(m.scarce, true, m.id);
    }
    assert.ok(listModels('agy').some(m => m.family === 'claude'));
  });

  test('기본 작업용 모델은 scarce가 아니다', () => {
    assert.equal(isScarce('gpt-6.1-sol'), false);
    assert.equal(isScarce('gpt-5.6-terra'), false);
    assert.equal(isScarce('gpt-6.2-sol'), false);
    for (const m of listModels('agy').filter(m => m.family === 'gemini')) {
      assert.equal(m.scarce, undefined, m.id);
    }
  });
});

describe('프로바이더 매핑', () => {
  test('agy 하나가 gemini와 claude를 함께 서빙한다 — 문자열 추론이 불가능한 이유', () => {
    // GPT-OSS(oss family)는 agy 1.5.29에서 사라졌다.
    const families = new Set(listModels('agy').map(m => m.family));
    assert.ok(families.has('gemini'));
    assert.ok(families.has('claude'));
  });

  test('같은 family가 서로 다른 프로바이더로 갈라진다', () => {
    // claude family가 agy에도 claude CLI에도 있다 → 이름으로는 결정 불가
    assert.equal(providerOf('claude-opus-5-5-high'), 'agy');
    assert.equal(providerOf('opus'), 'claude');
    assert.equal(familyOf('claude-opus-5-5-high'), familyOf('opus'));
  });

  test('billingProviderOf가 기존 스키마 라벨을 유지한다', () => {
    assert.equal(billingProviderOf('gpt-6.1-sol'), 'openai');
    assert.equal(billingProviderOf('gpt-5.6-sol'), 'openai');
    assert.equal(billingProviderOf('gemini-4-carbon-high'), 'google');
    assert.equal(billingProviderOf('gemini-4-neon-medium'), 'google');
    assert.equal(billingProviderOf('opus'), 'anthropic');
    assert.equal(billingProviderOf('claude-sonnet-5-5-high'), 'anthropic');
    // 과거 로그에 남은 퇴역 이름
    assert.equal(billingProviderOf('gpt-oss-120b-medium'), 'openai');
    assert.equal(billingProviderOf('gemini-3.8-flash-medium'), 'google');
  });

  test('billingProviderOf는 미등록 이름에도 throw하지 않는다', () => {
    // 과거 로그/저장된 비용 JSON에 남은 이름들
    assert.equal(billingProviderOf('claude-3-opus-20240229'), 'anthropic');
    assert.equal(billingProviderOf('gemini-2.5-pro'), 'google');
    assert.equal(billingProviderOf('gpt-4o'), 'openai');
    assert.equal(billingProviderOf('totally-unknown'), 'openai');
  });

  test('FAMILY_TO_BILLING_PROVIDER가 모든 family를 덮는다', () => {
    for (const m of Object.values(MODELS)) {
      assert.ok(FAMILY_TO_BILLING_PROVIDER[m.family], `family 매핑 누락: ${m.family}`);
    }
  });
});

describe('getModel — 미등록은 조용히 넘어가지 않는다', () => {
  test('미등록 모델은 유효 목록과 함께 throw', () => {
    assert.throws(
      () => getModel('gemini-3.1-pro-preview'),
      /Unknown model .*Registered models:/s
    );
  });

  test('등록 모델은 스펙 반환', () => {
    const m = getModel('gemini-4-carbon-high');
    assert.equal(m.provider, 'agy');
    assert.equal(m.family, 'gemini');
  });
});

describe('레지스트리 정합성', () => {
  test('모든 항목의 키와 id가 일치한다', () => {
    for (const [key, spec] of Object.entries(MODELS)) {
      assert.equal(key, spec.id, `키 "${key}"와 id "${spec.id}"가 다르다`);
    }
  });

  test('모든 항목이 양수 타임아웃과 동시성을 갖는다', () => {
    for (const m of Object.values(MODELS)) {
      assert.ok(m.timeoutMs > 0, `${m.id} timeoutMs`);
      assert.ok(m.concurrency > 0, `${m.id} concurrency`);
      assert.ok(m.label.length > 0, `${m.id} label`);
    }
  });

  test('quotaBlockMs 미지정 시 기본값', () => {
    assert.equal(quotaBlockMsFor('gpt-6.1-sol'), DEFAULT_QUOTA_BLOCK_MS);
    assert.equal(quotaBlockMsFor('not-a-model'), DEFAULT_QUOTA_BLOCK_MS);
  });

  test('listModels가 프로바이더별로 필터한다', () => {
    assert.equal(listModels('codex').length, 7);
    assert.equal(listModels('agy').length, 15);
    assert.equal(listModels('claude').length, 2);
    assert.equal(listModels().length, Object.keys(MODELS).length);
  });
});
