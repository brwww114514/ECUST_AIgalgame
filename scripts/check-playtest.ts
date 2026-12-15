/**
 * 《闭架》DeepSeek + Jev 试玩环境自检。
 *
 * 用法：
 *   npm run check:playtest            # 离线：只读配置与资源，零外部请求
 *   npm run check:playtest -- --live  # 真实探测：主模型与 Jev 各最多 1 次最小请求
 *
 * 输出绝不包含凭据、地址、请求/响应体、文件路径、原始异常或堆栈。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { endpointKindLabel, loadGatewayReference, readDotEnv } from "./check-playtest-env.ts";
import { analyzePlaytestConfig, type PlaytestConfigAnalysis } from "./check-playtest-config.ts";
import type { Finding } from "./check-playtest-types.ts";
import { checkClosedStacksResources } from "./check-playtest-resources.ts";
import {
  probeJev,
  probeMainModel,
  statusLabel,
  type ProbeResult,
} from "./check-playtest-live.ts";

export interface MainOptions {
  cwd?: string;
  baseEnv?: NodeJS.ProcessEnv;
  write?: (text: string) => void;
}

function keySourceLabel(source: PlaytestConfigAnalysis["jev"]["keySource"]): string {
  if (source === "env") return "OPENROUTER_API_KEY（项目 .env/环境变量）";
  if (source === "file") return "默认 key 文件回退";
  return "未配置";
}

function probeText(result: ProbeResult): string {
  const head = result.ok ? "通过" : `失败（${statusLabel(result.status)}）`;
  return `${head}；本次请求 ${result.requests} 次`;
}

export async function main(argv: readonly string[] = process.argv.slice(2), options: MainOptions = {}): Promise<number> {
  const write = options.write ?? ((text: string) => console.log(text));
  let live = false;
  for (const arg of argv) {
    if (arg === "--live") {
      live = true;
      continue;
    }
    write("用法：npm run check:playtest [-- --live]\n只支持 --live 参数；未执行检查，未发起任何外部请求。");
    return 1;
  }

  const cwd = options.cwd ?? process.cwd();
  const baseEnv = options.baseEnv ?? process.env;
  const dotenv = readDotEnv(path.join(cwd, ".env"));
  const gatewayReference = loadGatewayReference(cwd);
  const analysis = await analyzePlaytestConfig({
    cwd,
    baseEnv,
    dotenv: dotenv.values,
    ...(gatewayReference ? { gatewayReference } : {}),
  });
  const resources = await checkClosedStacksResources(analysis.contentDir);

  const errors: Finding[] = [
    ...analysis.errors,
    ...resources.errors,
    ...dotenv.errors.map((text) => ({ level: "error" as const, component: "env" as const, text })),
  ];
  const warnings: Finding[] = [
    ...analysis.warnings,
    ...(dotenv.warning ? [{ level: "warning" as const, component: "env" as const, text: dotenv.warning }] : []),
  ];
  const envBlocked = errors.some((finding) => finding.component === "env");

  const lines: string[] = [];
  lines.push(
    live
      ? "《闭架》试玩环境自检（--live；主模型与 Jev 各最多 1 次真实请求）"
      : "《闭架》试玩环境自检（离线；不发起任何网络请求）",
  );

  const llm = analysis.llm;
  const llmLine = envBlocked
    ? "配置无法确定（见下）"
    : llm.mode === "offline"
      ? "未配置（运行时将走离线 MOCK）"
      : errors.some((finding) => finding.component === "llm")
        ? "配置校验未通过（见下）"
        : `已配置（来源 ${llm.sourceLabel}；端点类型 ${endpointKindLabel(llm.endpointKind)}；超时 ${llm.timeoutMs}ms；${
          live ? "连通性见下方探测" : "离线未验证连通"
        }）`;
  lines.push(`- V2 主模型：${llmLine}`);

  const jev = analysis.jev;
  const jevLine = envBlocked
    ? "配置无法确定（见下）"
    : errors.some((finding) => finding.component === "jev")
      ? "配置校验未通过（见下）"
      : `已配置（端点类型 ${endpointKindLabel(jev.endpointKind)}；密钥来源 ${keySourceLabel(jev.keySource)}；超时 ${jev.timeoutMs}ms；${
        live ? "连通性见下方探测" : "离线未验证连通"
      }）`;
  lines.push(`- Jev：${jevLine}`);

  const auditLine = envBlocked
    ? "配置无法确定（见下）"
    : analysis.audit.configured
    ? `已配置（端点类型 ${endpointKindLabel(analysis.audit.endpointKind)}；本检查不探测审核器${
      warnings.some((finding) => finding.component === "audit") ? "；有警告见下" : ""
    }）`
    : "未独立配置（Noop 放行，不代表内容已审核；见下）";
  lines.push(`- 审核器：${auditLine}`);
  lines.push(`- 《闭架》资源：${resources.ok ? "通过" : "未通过（见下）"}`);
  lines.push(
    "- 检查范围：仅启动配置（项目 .env 优先于环境变量；环境变量优先于上次保存的模型设置；否则离线 MOCK）；运行中在界面切换模型不在本检查内。",
  );
  for (const note of analysis.notes) lines.push(`- 注意：${note}`);

  let probes: ProbeResult[] = [];
  if (live && errors.length === 0) {
    const mainProbe = await probeMainModel(
      {
        baseUrl: llm.baseUrl!,
        model: llm.model!,
        apiKey: llm.apiKey!,
        timeoutMs: llm.timeoutMs!,
      },
      { contentDir: analysis.contentDir },
    );
    const jevProbe = await probeJev({
      endpoint: jev.endpoint,
      timeoutMs: jev.timeoutMs,
      key: jev.key!,
    });
    probes = [mainProbe, jevProbe];
    lines.push(`- 主模型探测：${probeText(mainProbe)}`);
    lines.push(`- Jev 探测：${probeText(jevProbe)}`);
  }

  if (errors.length > 0 || warnings.length > 0) {
    lines.push("问题：");
    for (const finding of errors) lines.push(`- [错误] ${finding.text}`);
    for (const finding of warnings) lines.push(`- [警告] ${finding.text}`);
  }

  if (errors.length > 0) {
    if (live) {
      lines.push(
        `结果：阻断（${errors.length} 项错误、${warnings.length} 项警告）；配置未通过，未执行 --live 探测，未发起任何外部请求。`,
      );
    } else {
      lines.push(
        `结果：阻断（${errors.length} 项错误、${warnings.length} 项警告）；离线未发起任何外部请求。修正后请重跑。`,
      );
    }
    write(lines.join("\n"));
    return 1;
  }

  if (!live) {
    lines.push(`结果：通过（${warnings.length} 项警告）；离线未发起任何外部请求。`);
    write(lines.join("\n"));
    return 0;
  }

  const failed = probes.filter((probe) => !probe.ok).length;
  const requests = probes.reduce((sum, probe) => sum + probe.requests, 0);
  if (failed > 0) {
    lines.push(`结果：live 探测未通过（${failed} 项）；共发起 ${requests} 次请求，不重试；请按类别处理后重跑。`);
    write(lines.join("\n"));
    return 2;
  }
  lines.push(`结果：通过（${warnings.length} 项警告；共发起 ${requests} 次请求）。`);
  write(lines.join("\n"));
  return 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error("检查脚本执行失败（详情已隐藏）");
      process.exitCode = 1;
    },
  );
}
