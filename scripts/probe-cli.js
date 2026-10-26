#!/usr/bin/env node
// scripts/probe-cli.js
//
// 실 CLI 스모크 테스트. 유닛 테스트로는 잡을 수 없는 것들을 확인한다:
//  - CLI가 설치돼 있고 인증돼 있는가
//  - 우리가 만드는 argv를 CLI가 실제로 받아들이는가
//  - 응답 파싱이 실제 출력에 대해 동작하는가
//
// 사용법 (npm run build 이후):
//   node scripts/probe-cli.js --codex
//   node scripts/probe-cli.js --agy [--model gemini-3.8-flash-medium]
//   node scripts/probe-cli.js --codex [--model gpt-5.6-terra]
//   node scripts/probe-cli.js --claude
//   node scripts/probe-cli.js --all
//   node scripts/probe-cli.js --agy --deny-probe   # 권한 거부 분류 회귀 테스트
//   node scripts/probe-cli.js --all --schema --dump # 구조화 출력(--json-schema) + 원문 덤프
//   node scripts/probe-cli.js --truncate-probe      # maxBuffer 2KB로 잘라 <SUMMARY> 구제 확인
//   node scripts/probe-cli.js --stream-session [--capture f.ndjson]  # agy 지속 세션 2턴

import { pathToFileURL } from 'url';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, writeFileSync } from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, '..', 'dist');

const PROBE_PROMPT = 'Reply with exactly this one word and nothing else: PROBE_OK';
const EXPECTED = 'PROBE_OK';

function parseArgs(argv) {
  const args = { targets: [], model: undefined, denyProbe: false, schema: false, dump: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') args.targets = ['codex', 'agy', 'claude'];
    else if (a === '--codex') args.targets.push('codex');
    else if (a === '--agy') args.targets.push('agy');
    else if (a === '--claude') args.targets.push('claude');
    else if (a === '--model') args.model = argv[++i];
    else if (a === '--deny-probe') args.denyProbe = true;
    else if (a === '--schema') args.schema = true;   // 구조화 출력(--json-schema/--output-schema) 프로브
    else if (a === '--dump') args.dump = true;       // rawOutput을 stderr에 덤프 (테스트 픽스처 채취용)
    else if (a === '--truncate-probe') args.truncateProbe = true; // 잘린 출력 <SUMMARY> 구제 프로브
    else if (a === '--stream-session') args.streamSession = true; // agy stream-json 지속 세션 2턴 프로브
    else if (a === '--capture') args.capture = argv[++i];         // 세션 stdout 원문을 파일로 (픽스처용)
  }
  return args;
}

/**
 * agy 지속 세션 프로브. 프로세스 1개에 2턴을 보내 (1) 둘 다 SUCCESS, (2) 둘째 턴이
 * 첫 턴을 기억, (3) conversation_id 동일, (4) stdin 닫은 뒤 스스로 종료하는지 본다.
 */
async function streamSessionProbe(mods, modelOverride, captureFile) {
  const model = modelOverride || DEFAULT_MODEL.agy;
  const started = Date.now();
  const lines = [];
  const spawnCapturing = (cmd, args, opts) => {
    const h = mods.spawner.spawnCliSession(cmd, args, opts);
    h.onLine((l) => lines.push(l));
    return h;
  };
  const session = new mods.session.AgySession(`probe:${model}`, {
    model, sandbox: 'read-only', workspaceDir: process.cwd(), turnTimeoutMs: 240_000,
  }, { spawn: spawnCapturing });

  try {
    const r1 = await session.send('Reply with exactly the word PROBE_OK and nothing else.');
    const r2 = await session.send('Repeat the exact word you replied with in your previous answer, nothing else.');
    const cid = session.conversationId;
    session.close();
    const exited = await new Promise((res) => {
      const t0 = Date.now();
      const iv = setInterval(() => { if (!session.alive || Date.now() - t0 > 10_000) { clearInterval(iv); res(!session.alive); } }, 200);
    });
    if (captureFile) {
      writeFileSync(captureFile, lines.join('\n') + '\n', 'utf-8');
      process.stderr.write(`세션 stdout ${lines.length}줄 → ${captureFile}\n`);
    }
    const ok = r1.content.trim() === EXPECTED && r2.content.trim() === EXPECTED && !!cid && exited;
    return {
      providerId: 'agy',
      model,
      ok,
      usage: r2.usage,
      durationMs: Date.now() - started,
      note: `turn1=${JSON.stringify(r1.content.trim())} turn2=${JSON.stringify(r2.content.trim())} conversation_id=${cid} turns=${session.turns} exitedAfterEnd=${exited}`,
      error: ok ? undefined : '세션 프로브 조건 불충족',
    };
  } catch (err) {
    session.close();
    return { providerId: 'agy', model, ok: false, durationMs: Date.now() - started, error: `${err?.kind ? `[${err.kind}] ` : ''}${err?.message ?? String(err)}` };
  }
}

/**
 * 잘린 출력 구제 프로브. maxBuffer를 인위적으로 2KB로 걸어 agy stdout을 자르고,
 * 봉투 복원은 불가능해도 <SUMMARY> 블록은 살아나는지 본다. 프로덕션 코드 변경 없이
 * spawnCli 옵션만 바꾸므로 실제 잘림 경로를 그대로 탄다.
 */
async function truncateProbe(mods, modelOverride) {
  const model = modelOverride || DEFAULT_MODEL.agy;
  const started = Date.now();
  const prompt =
    'Write a 400-word essay about why software timeouts should be generous. ' +
    'Then, at the very end, add a block that starts with the exact line <SUMMARY> and ends with the exact line </SUMMARY>, ' +
    'containing exactly this sentence: Generous timeouts beat retries. PROBE_OK';
  const params = { prompt, model, timeoutMs: 240_000, sandbox: 'read-only', workspaceDir: process.cwd(), expertId: 'truncate-probe' };
  const args = mods.agyProvider.buildAgyArgs(params, prompt);
  const result = await mods.spawner.spawnCli(mods.config.config.cli.agyPath, args, {
    timeoutMs: params.timeoutMs,
    env: { TZ: 'UTC' },
    shell: false,
    label: 'agy(truncate-probe)',
    maxBuffer: 2_000,
  });
  const rescued = mods.rescue.rescueFromTruncatedStdout(result.stdout);
  const ok = result.stdoutTruncated && !!rescued && rescued.includes('PROBE_OK');
  if (!ok) {
    process.stderr.write(`\n──── stdout tail (${result.stdout.length} bytes) ────\n${result.stdout.slice(-1200)}\n──── end ────\n`);
  }
  return {
    providerId: 'agy',
    model,
    ok,
    durationMs: Date.now() - started,
    note: `stdoutTruncated=${result.stdoutTruncated} stdoutBytes=${result.stdout.length} rescued=${JSON.stringify(rescued)?.slice(0, 160)}`,
    error: ok ? undefined : (result.stdoutTruncated ? 'SUMMARY 복구 실패' : '잘림이 발생하지 않음 (maxBuffer 옵션이 무시됨?)'),
  };
}

/**
 * --schema 프로브에 쓰는 스키마와 기대값.
 * 프롬프트에 "JSON으로 답하라"고 쓰면 안 된다 — agy는 모델 답변을 받은 뒤 별도 턴에서
 * 스키마에 맞게 변환하므로(num_turns=2 실측), 모델이 직접 JSON을 쓰면 그 문자열이
 * answer 필드에 통째로 들어간다(이중 포장). 내용만 말하고 형태는 스키마에 맡긴다.
 */
const SCHEMA_PROMPT = 'Your answer is exactly the word PROBE_OK. Nothing else.';
const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

async function loadDist() {
  if (!existsSync(join(DIST, 'index.js'))) {
    console.error('dist/ 가 없습니다. 먼저 `npm run build` 를 실행하세요.');
    process.exit(2);
  }
  const url = (rel) => pathToFileURL(join(DIST, rel)).href;
  return {
    providers: await import(url('services/providers/index.js')),
    registry: await import(url('services/providers/registry.js')),
    agyProvider: await import(url('services/providers/agy-provider.js')),
    agyParse: await import(url('services/providers/agy-parse.js')),
    spawner: await import(url('services/providers/cli-spawner.js')),
    rescue: await import(url('services/providers/truncation-rescue.js')),
    session: await import(url('services/providers/agy-session.js')),
    config: await import(url('config.js')),
  };
}

const DEFAULT_MODEL = { codex: 'gpt-6.1-sol', agy: 'gemini-3.8-flash-medium', claude: 'sonnet' };

function fmt(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

async function probe(mods, providerId, modelOverride) {
  const model = modelOverride || DEFAULT_MODEL[providerId];
  const spec = mods.providers.MODELS[model];
  if (!spec) {
    return { providerId, model, ok: false, error: `미등록 모델: ${model}` };
  }
  if (spec.provider !== providerId) {
    return { providerId, model, ok: false, error: `${model}은 ${spec.provider} 소속입니다` };
  }

  const provider = mods.registry.providerFor(providerId);
  const started = Date.now();

  try {
    const result = await provider.call({
      prompt: PROBE_PROMPT,
      systemPrompt: 'You are a terse probe responder. Output nothing but what is asked.',
      model,
      // 프로브는 오래 기다릴 이유가 없다. 실패하면 빨리 알아야 한다.
      timeoutMs: Math.min(spec.timeoutMs, 240_000),
      sandbox: 'read-only',
      workspaceDir: process.cwd(),
      expertId: 'probe',
    });

    const content = result.content.trim();
    return {
      providerId,
      model: result.model,
      ok: content === EXPECTED,
      content,
      usage: result.usage,
      durationMs: Date.now() - started,
      error: content === EXPECTED ? undefined : `기대 "${EXPECTED}", 실제 "${content.slice(0, 120)}"`,
    };
  } catch (err) {
    return {
      providerId,
      model,
      ok: false,
      durationMs: Date.now() - started,
      error: `${err?.kind ? `[${err.kind}] ` : ''}${err?.message ?? String(err)}`,
    };
  }
}

/**
 * 구조화 출력 프로브. outputSchema를 주고 result.structured.answer === 'PROBE_OK' 인지 본다.
 * --dump 를 함께 주면 rawOutput을 stderr에 찍어 파서 테스트 픽스처로 쓸 수 있다.
 */
async function schemaProbe(mods, providerId, modelOverride, dump) {
  const model = modelOverride || DEFAULT_MODEL[providerId];
  const spec = mods.providers.MODELS[model];
  if (!spec) return { providerId, model, ok: false, error: `미등록 모델: ${model}` };
  if (spec.provider !== providerId) return { providerId, model, ok: false, error: `${model}은 ${spec.provider} 소속입니다` };

  const provider = mods.registry.providerFor(providerId);
  const started = Date.now();
  try {
    const result = await provider.call({
      prompt: SCHEMA_PROMPT,
      systemPrompt: 'You are a terse probe responder. Output nothing but what is asked.',
      model,
      timeoutMs: Math.min(spec.timeoutMs, 240_000),
      sandbox: 'read-only',
      workspaceDir: process.cwd(),
      expertId: 'schema-probe',
      outputSchema: SCHEMA,
    });
    if (dump) {
      process.stderr.write(`\n──── rawOutput (${providerId}/${model}) ────\n${result.rawOutput}\n──── end ────\n`);
    }
    const answer = result.structured && typeof result.structured === 'object'
      ? result.structured.answer
      : undefined;
    const ok = answer === EXPECTED;
    return {
      providerId,
      model: result.model,
      ok,
      usage: result.usage,
      durationMs: Date.now() - started,
      note: `structured=${JSON.stringify(result.structured)?.slice(0, 120)} content=${JSON.stringify(result.content.slice(0, 80))}`,
      error: ok ? undefined : `structured.answer 가 "${EXPECTED}" 가 아님`,
    };
  } catch (err) {
    if (dump && err?.raw) {
      process.stderr.write(`\n──── rawOutput on error (${providerId}/${model}) ────\n${err.raw}\n──── end ────\n`);
    }
    return {
      providerId,
      model,
      ok: false,
      durationMs: Date.now() - started,
      error: `${err?.kind ? `[${err.kind}] ` : ''}${err?.message ?? String(err)}`,
    };
  }
}

/**
 * 권한 거부 회귀 테스트.
 * --dangerously-skip-permissions를 일부러 빼고 파일 읽기를 시켜서
 * agy가 status:"SUCCESS" + 빈 응답을 내는지, 그리고 우리가 그걸
 * permission_denied로 분류하는지 확인한다. 유닛 테스트로는 불가능하다.
 */
async function denyProbe(mods, modelOverride) {
  const model = modelOverride || DEFAULT_MODEL.agy;
  const started = Date.now();

  const params = {
    prompt: 'Read package.json in the current directory and reply with only the version value.',
    model,
    timeoutMs: 180_000,
    sandbox: 'read-only',
    workspaceDir: process.cwd(),
    expertId: 'deny-probe',
  };

  // 정상 argv에서 권한 플래그만 제거
  const args = mods.agyProvider
    .buildAgyArgs(params, params.prompt)
    .filter((a) => a !== '--dangerously-skip-permissions');

  const result = await mods.spawner.spawnCli(mods.config.config.cli.agyPath, args, {
    timeoutMs: params.timeoutMs,
    env: { TZ: 'UTC' },
    shell: false,
    label: 'agy(deny-probe)',
  });

  const { envelope, preamble } = mods.agyParse.parseAgyStdout(result.stdout);
  const outcome = mods.agyParse.classifyAgy(envelope, preamble, result.exitCode, result.stderr);

  const kind = outcome.ok ? 'ok' : outcome.kind;
  const note = `exit=${result.exitCode} status=${envelope?.status ?? 'null'} kind=${kind}`;

  if (kind === 'permission_denied') {
    return { providerId: 'agy', model, ok: true, durationMs: Date.now() - started, note };
  }

  // 호출이 그냥 성공했다면 이 머신의 agy 설정이 툴을 미리 승인해 둔 것이다.
  // 그 경우 "거부" 시나리오 자체를 만들 수 없으므로 실패가 아니라 건너뛴 것으로 본다.
  // (분류 로직 자체는 agy-parse.test.ts 가 실측 페이로드로 검증한다)
  if (kind === 'ok') {
    const allow = readAgyAllowRules();
    if (allow.length > 0) {
      return {
        providerId: 'agy',
        model,
        ok: true,
        skipped: true,
        durationMs: Date.now() - started,
        note: `${note} — agy settings.json 의 permissions.allow [${allow.join(', ')}] 때문에 사전 승인됨. 거부 시나리오 재현 불가.`,
      };
    }
  }

  return {
    providerId: 'agy',
    model,
    ok: false,
    durationMs: Date.now() - started,
    note,
    error: `permission_denied로 분류되지 않음 (${kind})`,
  };
}

/** ~/.gemini/antigravity-cli/settings.json 의 permissions.allow 목록. 없으면 []. */
function readAgyAllowRules() {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const p = join(home, '.gemini', 'antigravity-cli', 'settings.json');
    if (!existsSync(p)) return [];
    const json = JSON.parse(readFileSync(p, 'utf-8'));
    const allow = json?.permissions?.allow;
    return Array.isArray(allow) ? allow : [];
  } catch {
    return [];
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.targets.length === 0 && !args.denyProbe && !args.truncateProbe && !args.streamSession) {
    console.error('대상을 지정하세요: --codex | --agy | --claude | --all [--deny-probe] [--truncate-probe] [--stream-session [--capture f]] [--schema --dump]');
    process.exit(2);
  }

  const mods = await loadDist();
  const results = [];

  for (const target of args.targets) {
    if (args.schema) {
      process.stderr.write(`▶ ${target} 구조화 출력 프로브 중...\n`);
      results.push(await schemaProbe(mods, target, args.model, args.dump));
    } else {
      process.stderr.write(`▶ ${target} 프로브 중...\n`);
      results.push(await probe(mods, target, args.model));
    }
  }

  if (args.streamSession) {
    process.stderr.write('▶ agy stream-json 지속 세션 프로브 중...\n');
    try {
      results.push(await streamSessionProbe(mods, args.model, args.capture));
    } catch (err) {
      results.push({ providerId: 'agy', model: '-', ok: false, error: `stream-session 실패: ${err?.message ?? err}` });
    }
  }

  if (args.truncateProbe) {
    process.stderr.write('▶ agy 잘린 출력 <SUMMARY> 구제 프로브 중...\n');
    try {
      results.push(await truncateProbe(mods, args.model));
    } catch (err) {
      results.push({ providerId: 'agy', model: '-', ok: false, error: `truncate-probe 실패: ${err?.message ?? err}` });
    }
  }

  if (args.denyProbe) {
    process.stderr.write('▶ agy 권한 거부 회귀 프로브 중...\n');
    try {
      results.push(await denyProbe(mods, args.model));
    } catch (err) {
      results.push({ providerId: 'agy', model: '-', ok: false, error: `deny-probe 실패: ${err?.message ?? err}` });
    }
  }

  console.log('');
  for (const r of results) {
    const mark = r.skipped ? '⏭️' : r.ok ? '✅' : '❌';
    const time = r.durationMs !== undefined ? ` (${fmt(r.durationMs)})` : '';
    console.log(`${mark} ${r.providerId} / ${r.model}${time}`);
    if (r.note) console.log(`   ${r.note}`);
    if (r.usage) {
      const u = r.usage;
      const cost = u.costUsd !== undefined ? `, $${u.costUsd.toFixed(4)}` : '';
      console.log(`   토큰 in=${u.inputTokens} out=${u.outputTokens}${u.reasoningTokens ? ` think=${u.reasoningTokens}` : ''}${cost}`);
    }
    if (r.error) console.log(`   ${r.error}`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 통과`);
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
