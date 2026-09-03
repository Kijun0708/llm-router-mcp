// src/services/expert-router.ts

import { ExpertResponse } from '../types.js';
import { experts, FALLBACK_CHAIN } from '../experts/index.js';
import { callExpert, RateLimitExceededError, ExpertCallError } from './cliproxy-client.js';
import { ERROR_POLICY, kindOf } from '../utils/errors.js';
import { billingProviderOf } from './providers/index.js';
import { callExpertWithTools } from './expert-with-tools.js';
import { logger } from '../utils/logger.js';
import { executeHooks } from '../hooks/index.js';
import { wrapWithPreamble, hasPreamble } from '../utils/worker-preamble.js';
import type { JsonSchema } from '../utils/structured-output.js';
import { threadStore, snapshotReferencedFiles } from './thread-store.js';

// ============================================================================
// Error Classification for Fallback Decision
// ============================================================================

/**
 * 폴백을 시도해야 하는 에러인지 판단.
 *
 * 판정 자체는 utils/errors.ts의 단일 분류표에 위임한다.
 * 예전에는 여기 인라인 문자열 매칭이 있었고, 같은 일을 하는 표가 총 5벌이라
 * 새 CLI 에러 문자열 하나를 처리하려면 최대 5곳을 고쳐야 했다.
 * 게다가 message.includes('400')이 "14002ms"에도 걸리는 등 오분류가 있었다.
 */
function shouldAttemptFallback(error: Error): { shouldFallback: boolean; reason: string } {
  const kind = kindOf(error);
  return { shouldFallback: ERROR_POLICY[kind].tryFallbackExpert, reason: kind };
}

/**
 * 폴백 시도 결과 기록
 */
interface FallbackAttempt {
  expertId: string;
  error: Error;
  reason: string;
  timestamp: number;
}

/**
 * 폴백 에러 상세 로깅
 */
function logFallbackError(
  originalExpertId: string,
  fallbackId: string,
  error: Error,
  attemptNumber: number,
  totalFallbacks: number
): void {
  const { reason } = shouldAttemptFallback(error);

  logger.warn({
    originalExpert: originalExpertId,
    fallbackExpert: fallbackId,
    attemptNumber,
    totalFallbacks,
    errorType: reason,
    errorMessage: error.message,
    errorName: error.name,
    stack: error.stack?.split('\n').slice(0, 3).join('\n') // 스택 상위 3줄만
  }, `Fallback attempt ${attemptNumber}/${totalFallbacks} failed`);
}

export interface WorkflowCallOptions {
  workflowId?: string;
  workflowType?: string;
  parentCallId?: string;
  callPhase?: string;
  sessionId?: string;
}

/**
 * 위치 인자가 9개까지 늘어난 호출 함수들에 새 옵션을 붙이기 위한 객체.
 * 마지막 인자로만 추가되므로 기존 호출부는 손대지 않아도 된다.
 * 폴백 전문가에도 그대로 적용된다 (outputSchema는 답의 형태이지 모델 선택이 아니다).
 */
export interface ExpertCallExtras {
  /** 최종 응답 JSON Schema. 결과는 ExpertResponse.structured. */
  outputSchema?: JsonSchema;
  /**
   * 이어갈 스레드 ID. 유효하면 이전 턴이 "[이전 대화]" 블록으로 프롬프트 앞에 붙고,
   * 이번 호출의 질문/답이 그 스레드에 기록된다. 만료/미존재면 새 스레드를 연다.
   */
  continuationId?: string;
  /** continuationId 없이도 새 스레드를 열어 ID를 돌려받고 싶을 때 true. */
  thread?: boolean;
  /** 스레드를 만든 툴 이름 (표시용). */
  threadTool?: string;
  /** 파일 지문 계산 기준 디렉터리. 기본 process.cwd(). */
  workspaceDir?: string;
  /** agy 지속 세션 키 (파일럿). */
  sessionKey?: string;
}

/**
 * 스레드 열기. continuationId가 유효하면 그 스레드의 이력 블록을, 아니면(그리고
 * thread=true면) 새 스레드를 만든다. 폴백 전문가도 같은 이력을 받아야 하므로
 * cliproxy-client가 아니라 폴백 루프 바깥인 여기서 한 번만 계산한다.
 */
function openThread(
  extras: ExpertCallExtras | undefined,
  expertId: string,
  cwd: string
): { threadId?: string; history: string } {
  if (!extras) return { history: '' };
  if (extras.continuationId) {
    const existing = threadStore.get(extras.continuationId);
    if (existing) {
      return { threadId: existing.thread_id, history: threadStore.buildHistoryBlock(existing.thread_id, cwd) };
    }
    logger.warn({ continuationId: extras.continuationId, expertId }, 'continuation_id not found or expired, starting a new thread');
    return { threadId: threadStore.create(expertId, extras.threadTool ?? 'consult_expert').thread_id, history: '' };
  }
  if (extras.thread) {
    return { threadId: threadStore.create(expertId, extras.threadTool ?? 'consult_expert').thread_id, history: '' };
  }
  return { history: '' };
}

/** 성공한 호출의 질문/답을 스레드에 기록하고 응답에 continuationId를 붙인다. */
function finishThread(
  threadId: string | undefined,
  userPrompt: string,
  context: string | undefined,
  result: ExpertResponse,
  cwd: string
): ExpertResponse {
  if (!threadId) return result;
  const userText = context ? `${userPrompt}\n\n[컨텍스트]\n${context}` : userPrompt;
  const now = new Date().toISOString();
  threadStore.addTurns(threadId, [
    { role: 'user', content: userText, ...snapshotReferencedFiles(userText, cwd), timestamp: now },
    { role: 'assistant', content: result.response, expert: result.actualExpert, model: result.actualModel, timestamp: now },
  ]);
  return { ...result, continuationId: threadId };
}

export async function callExpertWithFallback(
  expertId: string,
  prompt: string,
  context?: string,
  skipCache: boolean = false,
  imagePath?: string,
  applyPreamble: boolean = false,
  workflowOptions?: WorkflowCallOptions,
  // 명시 모델은 1차 전문가에만 적용한다. 폴백 전문가는 자기 기본 모델을 쓴다 —
  // scarce 모델(Claude)이 폴백 체인 전체로 번지면 opt-in 가드가 무의미해진다.
  requestedModel?: string,
  extras?: ExpertCallExtras
): Promise<ExpertResponse> {
  const expert = experts[expertId];

  if (!expert) {
    throw new Error(`Unknown expert: ${expertId}`);
  }

  const startTime = Date.now();

  // Execute onExpertCall hooks
  const preHookResult = await executeHooks('onExpertCall', {
    expertId,
    model: expert.model,
    prompt,
    context,
    skipCache,
    ...workflowOptions
  });

  // Check if hooks blocked the call
  if (preHookResult.decision === 'block') {
    throw new Error(`Expert call blocked by hook: ${preHookResult.reason || 'No reason provided'}`);
  }

  // Apply any injected context from hooks
  const finalContext = preHookResult.injectMessage
    ? (context ? `${context}\n\n${preHookResult.injectMessage}` : preHookResult.injectMessage)
    : context;

  // Worker Preamble 적용 (orchestrate 모드에서만)
  const basePrompt = (applyPreamble && !hasPreamble(prompt))
    ? wrapWithPreamble(prompt)
    : prompt;

  // continuation_id 스레드: 이전 대화를 프롬프트 앞에 붙인다 (폴백 전문가도 동일).
  const threadCwd = extras?.workspaceDir ?? process.cwd();
  const { threadId, history } = openThread(extras, expertId, threadCwd);
  const finalPrompt = history ? `${history}\n\n${basePrompt}` : basePrompt;
  if (threadId) {
    logger.debug({ expertId, threadId, historyChars: history.length }, 'Thread attached to expert call');
  }

  try {
    const result = await callExpert(expert, finalPrompt, {
      context: finalContext, skipCache, imagePath, model: requestedModel,
      outputSchema: extras?.outputSchema, sessionKey: extras?.sessionKey,
    });
    const durationMs = Date.now() - startTime;

    // Execute onExpertResult hooks
    await executeHooks('onExpertResult', {
      expertId,
      model: expert.model,
      response: result.response,
      responseLength: result.response.length,
      durationMs,
      fromCache: result.cached || false,
      usedFallback: false,
      ...workflowOptions
    });

    return finishThread(threadId, basePrompt, finalContext, result, threadCwd);
  } catch (error) {
    const primaryError = error as Error;
    const { shouldFallback: primaryShouldFallback, reason: primaryReason } = shouldAttemptFallback(primaryError);

    // 폴백 불가능한 에러는 즉시 throw (인증 에러, 잘못된 요청 등)
    if (!primaryShouldFallback) {
      await executeHooks('onError', {
        errorMessage: primaryError.message,
        source: `expert:${expertId}`,
        recoverable: false,
        errorType: primaryReason
      });
      throw error;
    }

    // Rate Limit인 경우 onRateLimit 훅 실행
    if (primaryError instanceof RateLimitExceededError) {
      const fallbacks = FALLBACK_CHAIN[expertId] || [];
      await executeHooks('onRateLimit', {
        provider: getProviderFromModel(expert.model),
        model: expert.model,
        expertId,
        fallbackAvailable: fallbacks.length > 0
      });
    }

    const fallbacks = FALLBACK_CHAIN[expertId] || [];
    logger.warn({ expertId, error: primaryError.message, reason: primaryReason }, 'Primary expert failed, trying fallbacks');

    // 폴백 시도 기록
    const fallbackAttempts: FallbackAttempt[] = [{
      expertId,
      error: primaryError,
      reason: primaryReason,
      timestamp: Date.now()
    }];

    // 폴백 체인 시도
    for (let i = 0; i < fallbacks.length; i++) {
      const fallbackId = fallbacks[i];
      const fallbackExpert = experts[fallbackId];

      if (!fallbackExpert) {
        logger.error({ fallbackId }, 'Fallback expert not found in registry');
        continue;
      }

      try {
        logger.info({
          from: expertId,
          to: fallbackId,
          attemptNumber: i + 1,
          totalFallbacks: fallbacks.length,
          model: fallbackExpert.model
        }, 'Attempting fallback');

        // 폴백 전문가에 대한 훅 실행
        const fallbackPreHookResult = await executeHooks('onExpertCall', {
          expertId: fallbackId,
          model: fallbackExpert.model,
          prompt: finalPrompt,
          context: finalContext,
          skipCache,
          isFallback: true,
          originalExpert: expertId,
          ...workflowOptions
        });

        if (fallbackPreHookResult.decision === 'block') {
          logger.warn({ fallbackId, reason: fallbackPreHookResult.reason }, 'Fallback blocked by hook');
          continue;
        }

        const fallbackStartTime = Date.now();
        const result = await callExpert(fallbackExpert, finalPrompt, {
          context: finalContext, skipCache, imagePath,
          outputSchema: extras?.outputSchema, sessionKey: extras?.sessionKey,
        });
        const fallbackDurationMs = Date.now() - fallbackStartTime;

        logger.info({
          fallbackId,
          durationMs: fallbackDurationMs,
          attemptNumber: i + 1
        }, 'Fallback succeeded');

        // Execute onExpertResult hooks for fallback
        await executeHooks('onExpertResult', {
          expertId: fallbackId,
          model: fallbackExpert.model,
          response: result.response,
          responseLength: result.response.length,
          durationMs: fallbackDurationMs,
          fromCache: result.cached || false,
          usedFallback: true,
          originalExpert: expertId,
          fallbackAttempts: fallbackAttempts.length,
          ...workflowOptions
        });

        return finishThread(threadId, basePrompt, finalContext, {
          ...result,
          fellBack: true,
          actualExpert: fallbackId
        }, threadCwd);
      } catch (fallbackError) {
        const fbError = fallbackError as Error;
        const { shouldFallback, reason } = shouldAttemptFallback(fbError);

        // 에러 기록
        fallbackAttempts.push({
          expertId: fallbackId,
          error: fbError,
          reason,
          timestamp: Date.now()
        });

        // 상세 로깅
        logFallbackError(expertId, fallbackId, fbError, i + 1, fallbacks.length);

        // 치명적 에러는 즉시 throw (폴백 무의미)
        if (!shouldFallback) {
          logger.error({
            fallbackId,
            errorType: reason,
            message: fbError.message
          }, 'Fatal error during fallback, stopping fallback chain');

          await executeHooks('onError', {
            errorMessage: fbError.message,
            source: `expert:${fallbackId}`,
            recoverable: false,
            errorType: reason
          });

          throw fbError;
        }

        // 폴백 가능한 에러는 다음 폴백 시도
        continue;
      }
    }

    // 모든 폴백 실패 - 상세 에러 정보 포함
    const attemptSummary = fallbackAttempts.map(a =>
      `${a.expertId} (${a.reason}: ${a.error.message.substring(0, 50)})`
    ).join(' -> ');

    const exhaustedError = new Error(
      `All experts exhausted for ${expertId}. ` +
      `Chain: ${attemptSummary}. ` +
      `Please try again later.`
    );

    // 모든 시도 에러 로깅
    logger.error({
      originalExpert: expertId,
      totalAttempts: fallbackAttempts.length,
      attempts: fallbackAttempts.map(a => ({
        expert: a.expertId,
        reason: a.reason,
        error: a.error.message.substring(0, 100)
      }))
    }, 'All fallback attempts exhausted');

    await executeHooks('onError', {
      errorMessage: exhaustedError.message,
      source: `expert:${expertId}`,
      recoverable: false,
      fallbackAttempts: fallbackAttempts.length
    });

    throw exhaustedError;
  }
}

/**
 * 모델명 → 과금/집계용 프로바이더 라벨.
 * 레지스트리가 단일 소스이며, 미등록 이름(과거 로그 등)에도 안전하다.
 */
function getProviderFromModel(model: string): string {
  return billingProviderOf(model);
}

/**
 * 도구 사용 가능한 전문가 호출 (폴백 지원)
 */
export async function callExpertWithToolsAndFallback(
  expertId: string,
  prompt: string,
  context?: string,
  skipCache: boolean = false,
  enableTools: boolean = true,
  imagePath?: string,
  applyPreamble: boolean = false,
  workflowOptions?: WorkflowCallOptions,
  // 명시 모델은 1차 전문가에만 적용한다. 폴백 전문가는 자기 기본 모델을 쓴다 —
  // scarce 모델(Claude)이 폴백 체인 전체로 번지면 opt-in 가드가 무의미해진다.
  requestedModel?: string,
  extras?: ExpertCallExtras
): Promise<ExpertResponse> {
  const expert = experts[expertId];

  if (!expert) {
    throw new Error(`Unknown expert: ${expertId}`);
  }

  const startTime = Date.now();

  // Execute onExpertCall hooks
  const preHookResult = await executeHooks('onExpertCall', {
    expertId,
    model: expert.model,
    prompt,
    context,
    skipCache,
    ...workflowOptions
  });

  // Check if hooks blocked the call
  if (preHookResult.decision === 'block') {
    throw new Error(`Expert call blocked by hook: ${preHookResult.reason || 'No reason provided'}`);
  }

  // Apply any injected context from hooks
  const finalContext = preHookResult.injectMessage
    ? (context ? `${context}\n\n${preHookResult.injectMessage}` : preHookResult.injectMessage)
    : context;

  // Worker Preamble 적용 (orchestrate 모드에서만)
  const basePrompt = (applyPreamble && !hasPreamble(prompt))
    ? wrapWithPreamble(prompt)
    : prompt;

  // continuation_id 스레드: 이전 대화를 프롬프트 앞에 붙인다 (폴백 전문가도 동일).
  const threadCwd = extras?.workspaceDir ?? process.cwd();
  const { threadId, history } = openThread(extras, expertId, threadCwd);
  const finalPrompt = history ? `${history}\n\n${basePrompt}` : basePrompt;
  if (threadId) {
    logger.debug({ expertId, threadId, historyChars: history.length }, 'Thread attached to expert call');
  }

  try {
    const result = await callExpertWithTools(expert, finalPrompt, {
      requestedModel,
      context: finalContext,
      skipCache,
      enableTools: enableTools && expert.toolChoice !== "none",
      imagePath,
      outputSchema: extras?.outputSchema,
    });

    const durationMs = Date.now() - startTime;

    // Execute onExpertResult hooks
    await executeHooks('onExpertResult', {
      expertId,
      model: expert.model,
      response: result.response,
      responseLength: result.response.length,
      durationMs,
      fromCache: result.cached || false,
      usedFallback: false,
      ...workflowOptions
    });

    return finishThread(threadId, basePrompt, finalContext, result, threadCwd);
  } catch (error) {
    const primaryError = error as Error;
    const { shouldFallback: primaryShouldFallback, reason: primaryReason } = shouldAttemptFallback(primaryError);

    // 폴백 불가능한 에러는 즉시 throw (인증 에러, 잘못된 요청 등)
    if (!primaryShouldFallback) {
      await executeHooks('onError', {
        errorMessage: primaryError.message,
        source: `expert:${expertId}`,
        recoverable: false,
        errorType: primaryReason
      });
      throw error;
    }

    // Rate Limit인 경우 onRateLimit 훅 실행
    if (primaryError instanceof RateLimitExceededError) {
      const fallbacks = FALLBACK_CHAIN[expertId] || [];
      await executeHooks('onRateLimit', {
        provider: getProviderFromModel(expert.model),
        model: expert.model,
        expertId,
        fallbackAvailable: fallbacks.length > 0
      });
    }

    const fallbacks = FALLBACK_CHAIN[expertId] || [];
    logger.warn({ expertId, error: primaryError.message, reason: primaryReason }, 'Primary expert failed, trying fallbacks');

    // 폴백 시도 기록
    const fallbackAttempts: FallbackAttempt[] = [{
      expertId,
      error: primaryError,
      reason: primaryReason,
      timestamp: Date.now()
    }];

    // 폴백 체인 시도
    for (let i = 0; i < fallbacks.length; i++) {
      const fallbackId = fallbacks[i];
      const fallbackExpert = experts[fallbackId];

      if (!fallbackExpert) {
        logger.error({ fallbackId }, 'Fallback expert not found in registry');
        continue;
      }

      try {
        logger.info({
          from: expertId,
          to: fallbackId,
          attemptNumber: i + 1,
          totalFallbacks: fallbacks.length,
          model: fallbackExpert.model,
          toolsEnabled: enableTools && fallbackExpert.toolChoice !== "none"
        }, 'Attempting fallback with tools');

        // 폴백 전문가에 대한 훅 실행
        const fallbackPreHookResult = await executeHooks('onExpertCall', {
          expertId: fallbackId,
          model: fallbackExpert.model,
          prompt: finalPrompt,
          context: finalContext,
          skipCache,
          isFallback: true,
          originalExpert: expertId,
          ...workflowOptions
        });

        if (fallbackPreHookResult.decision === 'block') {
          logger.warn({ fallbackId, reason: fallbackPreHookResult.reason }, 'Fallback blocked by hook');
          continue;
        }

        const fallbackStartTime = Date.now();
        const result = await callExpertWithTools(fallbackExpert, finalPrompt, {
          context: finalContext,
          skipCache,
          enableTools: enableTools && fallbackExpert.toolChoice !== "none",
          imagePath,
          outputSchema: extras?.outputSchema,
        });
        const fallbackDurationMs = Date.now() - fallbackStartTime;

        logger.info({
          fallbackId,
          durationMs: fallbackDurationMs,
          attemptNumber: i + 1,
          toolsUsed: result.toolsUsed?.length || 0
        }, 'Fallback with tools succeeded');

        // Execute onExpertResult hooks for fallback
        await executeHooks('onExpertResult', {
          expertId: fallbackId,
          model: fallbackExpert.model,
          response: result.response,
          responseLength: result.response.length,
          durationMs: fallbackDurationMs,
          fromCache: result.cached || false,
          usedFallback: true,
          originalExpert: expertId,
          fallbackAttempts: fallbackAttempts.length,
          ...workflowOptions
        });

        return finishThread(threadId, basePrompt, finalContext, {
          ...result,
          fellBack: true,
          actualExpert: fallbackId
        }, threadCwd);
      } catch (fallbackError) {
        const fbError = fallbackError as Error;
        const { shouldFallback, reason } = shouldAttemptFallback(fbError);

        // 에러 기록
        fallbackAttempts.push({
          expertId: fallbackId,
          error: fbError,
          reason,
          timestamp: Date.now()
        });

        // 상세 로깅
        logFallbackError(expertId, fallbackId, fbError, i + 1, fallbacks.length);

        // 치명적 에러는 즉시 throw
        if (!shouldFallback) {
          logger.error({
            fallbackId,
            errorType: reason,
            message: fbError.message
          }, 'Fatal error during fallback, stopping fallback chain');

          await executeHooks('onError', {
            errorMessage: fbError.message,
            source: `expert:${fallbackId}`,
            recoverable: false,
            errorType: reason
          });

          throw fbError;
        }

        continue;
      }
    }

    // 모든 폴백 실패 - 상세 에러 정보 포함
    const attemptSummary = fallbackAttempts.map(a =>
      `${a.expertId} (${a.reason}: ${a.error.message.substring(0, 50)})`
    ).join(' -> ');

    const exhaustedError = new Error(
      `All experts exhausted for ${expertId}. ` +
      `Chain: ${attemptSummary}. ` +
      `Please try again later.`
    );

    logger.error({
      originalExpert: expertId,
      totalAttempts: fallbackAttempts.length,
      attempts: fallbackAttempts.map(a => ({
        expert: a.expertId,
        reason: a.reason,
        error: a.error.message.substring(0, 100)
      }))
    }, 'All fallback attempts exhausted');

    await executeHooks('onError', {
      errorMessage: exhaustedError.message,
      source: `expert:${expertId}`,
      recoverable: false,
      fallbackAttempts: fallbackAttempts.length
    });

    throw exhaustedError;
  }
}

// 병렬 호출 지원
export async function callExpertsParallel(
  calls: Array<{ expertId: string; prompt: string; context?: string; extras?: ExpertCallExtras }>,
  workflowOptions?: WorkflowCallOptions
): Promise<ExpertResponse[]> {
  return Promise.all(
    calls.map(({ expertId, prompt, context, extras }) =>
      callExpertWithFallback(expertId, prompt, context, false, undefined, false, workflowOptions, undefined, extras)
    )
  );
}
