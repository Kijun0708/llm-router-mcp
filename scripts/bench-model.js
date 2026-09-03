#!/usr/bin/env node
// scripts/bench-model.js
//
// 모델 품질/시간 벤치마크. CLAUDE.md "모델 선택 근거" 표의 과제를 그대로 재현한다:
//   "src/services/providers/model-chain.ts 를 읽고 진짜 버그 찾기"
// 사용법 (npm run build 이후):
//   node scripts/bench-model.js --model gemini-3.8-flash-medium [--out result.md]

import { pathToFileURL } from 'url';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { writeFileSync } from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DIST = join(ROOT, 'dist');

const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined;
if (!model) { console.error('--model 필요'); process.exit(2); }

const url = (rel) => pathToFileURL(join(DIST, rel)).href;
const providers = await import(url('services/providers/index.js'));
const registry = await import(url('services/providers/registry.js'));

const spec = providers.MODELS[model];
if (!spec) { console.error(`미등록 모델: ${model}`); process.exit(2); }

const PROMPT = [
  'src/services/providers/model-chain.ts 파일을 읽고 진짜 버그를 찾아라.',
  '각 지적마다 줄번호와 근거(해당 코드 인용)를 대고, 왜 버그인지 재현 시나리오를 한 줄로 써라.',
  '스타일/취향 지적은 제외하고 실제로 잘못 동작하는 것만 보고해라.',
  '확신이 없는 항목은 "추정"이라고 표시해라.',
].join('\n');

const provider = registry.providerFor(spec.provider);
const started = Date.now();
try {
  const r = await provider.call({
    prompt: PROMPT,
    systemPrompt: '너는 TypeScript 코드 리뷰어다. 파일을 직접 읽고 답하라. 한국어로 답하라.',
    model,
    timeoutMs: spec.timeoutMs,
    sandbox: 'read-only',
    workspaceDir: ROOT,
    expertId: 'bench',
  });
  const ms = Date.now() - started;
  const u = r.usage ?? {};
  const header = `## ${model}\n- 시간: ${(ms / 1000).toFixed(1)}s\n- 토큰: in=${u.inputTokens ?? '?'} out=${u.outputTokens ?? '?'} think=${u.reasoningTokens ?? u.thinkingTokens ?? '?'}\n\n`;
  const body = header + r.content + '\n';
  if (outFile) writeFileSync(outFile, body, 'utf-8');
  console.log(body);
} catch (err) {
  console.error(`❌ ${model} (${((Date.now() - started) / 1000).toFixed(1)}s): ${err.message}`);
  process.exit(1);
}
