// src/services/providers/agy-stream-parse.ts
//
// agy `--output-format stream-json` 줄 파서. 순수 함수.
//
// 2026-09-03 agy 1.1.24 실측 (fixtures/agy-stream-1.1.24.ndjson):
//   {"event":"init","conversation_id":"…","init":{"model":"…","cwd":"…","tools":[…]}}
//   {"event":"step_update","step_update":{"conversation_id":"…","step_index":1,"state":"DONE",
//      "step_type":"agent_response","text_delta":"PROBE_OK\n","usage":{…}}}
//   {"event":"result","result":{"conversation_id":"…","status":"SUCCESS","response":"PROBE_OK\n",
//      "duration_seconds":1.75,"num_turns":1,"usage":{…}}}
// - init은 세션당 1회. result는 턴마다 1회이며 num_turns는 누적값.
// - result.result 는 --output-format json 봉투(AgyEnvelope)와 같은 필드다 → classifyAgy 재사용.

import type { AgyEnvelope } from './agy-parse.js';

export type AgyStreamEvent =
  | { type: 'init'; conversationId: string; model?: string }
  | { type: 'result'; envelope: AgyEnvelope }
  | { type: 'step'; stepType?: string; state?: string }
  | { type: 'other'; event?: string };

function isEnvelope(v: unknown): v is AgyEnvelope {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return typeof o.status === 'string' && typeof o.usage === 'object' && o.usage !== null;
}

/** JSON이 아니거나 event 필드가 없으면 null (모델이 답 안에서 JSON을 써도 오인하지 않도록). */
export function parseAgyStreamLine(line: string): AgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj.event !== 'string') return null;

  switch (obj.event) {
    case 'init': {
      const init = (obj.init ?? {}) as Record<string, unknown>;
      return {
        type: 'init',
        conversationId: String(obj.conversation_id ?? ''),
        model: typeof init.model === 'string' ? init.model : undefined,
      };
    }
    case 'result':
      return isEnvelope(obj.result) ? { type: 'result', envelope: obj.result } : { type: 'other', event: 'result' };
    case 'step_update': {
      const su = (obj.step_update ?? {}) as Record<string, unknown>;
      return {
        type: 'step',
        stepType: typeof su.step_type === 'string' ? su.step_type : undefined,
        state: typeof su.state === 'string' ? su.state : undefined,
      };
    }
    default:
      return { type: 'other', event: obj.event };
  }
}

/** 세션 stdin에 쓰는 사용자 턴 한 줄 (개행 포함). */
export function encodeAgyUserTurn(content: string): string {
  return JSON.stringify({ event: 'user', message: { content } }) + '\n';
}
