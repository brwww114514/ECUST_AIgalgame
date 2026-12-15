/** 试玩环境自检的测试工具：临时工作区、脱敏子进程、本地受控 HTTP 服务。 */
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const CONTENT_DIR = path.join(REPO_ROOT, "content");
const SCRIPT = path.join(REPO_ROOT, "scripts", "check-playtest.ts");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

export interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface Workspace {
  dir: string;
  home: string;
  data: string;
  cleanup: () => void;
}

export function makeWorkspace(): Workspace {
  const dir = mkdtempSync(path.join(tmpdir(), "playtest-check-"));
  const home = path.join(dir, "home");
  const data = path.join(dir, "data");
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  return { dir, home, data, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 全部 GALGAME_* / OPENROUTER_API_KEY 从父进程剔除，避免仓库真实 .env/环境进入测试。 */
export function runPlaytestCli(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  args: readonly string[] = [],
): Promise<CliResult> {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GALGAME_") || key === "OPENROUTER_API_KEY") continue;
    clean[key] = value;
  }
  // 必须异步 spawn：测试进程里的本地 mock server 需要在 CLI 子进程运行期间
  // 继续处理事件循环，spawnSync 会把 mock server 一起阻塞住。
  return new Promise<CliResult>((resolve) => {
    const child = spawn(process.execPath, [TSX_CLI, SCRIPT, ...args], {
      cwd: workspace.dir,
      env: { ...clean, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CliResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ status: null, stdout, stderr, signal: "SIGKILL", error: "CLI 超时" });
    }, 25_000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish({ status: null, stdout, stderr, signal: null, error: String(error) });
    });
    child.on("close", (code, signal) => {
      finish({ status: code, stdout, stderr, signal });
    });
  });
}

export function baseEnv(workspace: Workspace, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    HOME: workspace.home,
    GALGAME_CONTENT_DIR: CONTENT_DIR,
    GALGAME_DATA_DIR: workspace.data,
    ...extra,
  };
}

export function writeDotEnv(workspace: Workspace, lines: readonly string[]): void {
  writeFileSync(path.join(workspace.dir, ".env"), `${lines.join("\n")}\n`, "utf8");
}

export function writeGatewayTemplate(workspace: Workspace, llmBaseUrl: string, jevEndpoint: string): void {
  writeFileSync(
    path.join(workspace.dir, ".env.gateway.example"),
    [
      `GALGAME_LLM_BASE_URL=${llmBaseUrl}`,
      "GALGAME_LLM_API_KEY=REPLACE_WITH_LLM_KEY",
      "GALGAME_LLM_MODEL=REPLACE_WITH_LLM_MODEL",
      `GALGAME_JEV_ENDPOINT=${jevEndpoint}`,
      "OPENROUTER_API_KEY=REPLACE_WITH_JEV_KEY",
      "",
    ].join("\n"),
    "utf8",
  );
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export async function startMockServer(
  handler: (request: RecordedRequest, res: ServerResponse) => void | Promise<void>,
): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      Promise.resolve(handler(recorded, res)).catch(() => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end("mock handler failed");
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock server 没有监听地址");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function llmSpeakBody(): unknown {
  return {
    choices: [
      {
        message: { content: JSON.stringify({ kind: "speak", utterance: { content: "自检通过" } }) },
        finish_reason: "stop",
      },
    ],
  };
}

export function llmSilentBody(): unknown {
  return {
    choices: [
      {
        message: { content: JSON.stringify({ kind: "silent", reason: "marker-llm-body" }) },
        finish_reason: "stop",
      },
    ],
  };
}

export function jevReadyBody(): unknown {
  return {
    model: "typesafe/jev-1.14",
    answers: {
      ready: { type: "choice", choice: "yes", probabilities: { yes: 0.9, no: 0.1 } },
    },
  };
}

export function jevBadChoiceBody(): unknown {
  return {
    model: "typesafe/jev-1.14",
    answers: {
      ready: { type: "choice", choice: "no", probabilities: { yes: 0.9, no: 0.1 } },
    },
  };
}
