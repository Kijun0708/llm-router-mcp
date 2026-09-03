import { useState, useEffect } from 'react';
import type { ActiveCall } from '../types';
import { formatDuration } from '../utils/formatters';
import { SessionBadge } from './SessionBadge';
import './ActiveCalls.css';

interface Props {
  calls: Record<string, ActiveCall>;
  /** 서버 model-registry 스냅샷. 예전엔 여기 하드코딩 표가 있어 서버와 어긋났다. */
  modelTimeouts: Record<string, number>;
}

function getTimeoutForModel(model: string, timeouts: Record<string, number>): number {
  const m = model.toLowerCase();
  // 정확 일치 우선, 없으면 가장 긴 접두 매칭 (과거 로그의 옛 슬러그 대비)
  if (timeouts[m] !== undefined) return timeouts[m];
  const hit = Object.keys(timeouts)
    .filter((key) => m.includes(key.toLowerCase()))
    .sort((a, b) => b.length - a.length)[0];
  return hit ? timeouts[hit] : 600_000; // 기본 10분
}

function getTimeoutLevel(ratio: number): string {
  if (ratio >= 0.8) return 'danger';
  if (ratio >= 0.5) return 'warn';
  return 'ok';
}

export function ActiveCalls({ calls, modelTimeouts }: Props) {
  const [now, setNow] = useState(Date.now());
  const entries = Object.values(calls);

  useEffect(() => {
    if (entries.length === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [entries.length]);

  if (entries.length === 0) {
    return (
      <div className="panel">
        <h2 className="panel-title">ACTIVE CALLS</h2>
        <div className="empty-state">대기 중</div>
      </div>
    );
  }

  return (
    <div className="panel">
      <h2 className="panel-title">
        ACTIVE CALLS <span className="count-badge">{entries.length}</span>
      </h2>
      <div className="calls-list">
        {entries.map((call) => {
          const elapsed = now - new Date(call.startedAt).getTime();
          const timeout = getTimeoutForModel(call.model, modelTimeouts);
          const ratio = elapsed / timeout;
          const level = getTimeoutLevel(ratio);
          const pct = Math.min(ratio * 100, 100);

          return (
            <div key={call.id} className="call-item">
              <div className="call-info">
                <span className="status-dot active" />
                <span className="expert-name">{call.expertId}</span>
                <span className={`provider-badge ${call.provider}`}>
                  {call.provider}
                </span>
                <span className="model-name">{call.model}</span>
                {call.callPhase && (
                  <span className="call-phase">{call.callPhase}</span>
                )}
                {call.workflowId && (
                  <span className="call-workflow-tag">workflow</span>
                )}
                {call.sessionId && <SessionBadge sessionId={call.sessionId} />}
              </div>
              <div className="call-right">
                <div className="timeout-bar-track">
                  <div
                    className={`timeout-bar-fill level-${level}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className={`timer timer-${level}`}>{formatDuration(elapsed)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
