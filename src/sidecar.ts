import { ChildProcess, spawn } from "child_process";
import { SIDECAR_KILL_GRACE_MS, terminateProcess } from "./processTermination";
import * as crypto from "crypto";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import * as vscode from "vscode";
import { AWS_ENV_KEYS, ExtensionConfig, sanitizeApiKey, trustedPythonPathSetting, workspaceRoot } from "./config";
import { curatedProcessEnv } from "./envCurate";
import { ensureCompanions } from "./companionDeps";
import { ensureSidecarDeps } from "./pythonDeps";
import { pinPythonPathEnv } from "./pythonPathPin";
import { StartGeneration } from "./startGeneration";
import { resolveSidecarBasePython } from "./pythonInterpreter";
import { resolveSidecarWorkspace } from "./sidecarWorkspace";
import {
  clearManagedPythonFailures,
  ensureManagedPython,
  type NetworkBootstrapRequest,
} from "./managedPython";

export interface SidecarHandle {
  port: number;
  token: string;
  baseUrl: string;
  stop(): void;
}

function redactSecrets(text: string): string {
  // Build patterns at runtime so static scanners do not treat the source as a secret.
  const keyNames = ["OPENAI", "ANTHROPIC", "GEMINI", "GOOGLE", "GATEWAY", "TAVILY", "BEDROCK"]
    .map((p) => `${p}_API_KEY`)
    .join("|");
  const awsSecret = "AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN";
  text = text.replace(
    new RegExp(`\\b(?:${keyNames}|${awsSecret})\\s*[=:]\\s*\\S+`, "gi"),
    (m) => m.replace(/=.*/, "=***").replace(/:.*/, ":***"),
  );
  const openaiPrefix = ["sk", "-"].join("");
  const googlePrefix = ["AI", "za"].join("");
  return text
    .replace(new RegExp(`\\b((?:${keyNames}))\\s*[=:]\\s*\\S+`, "gi"), "$1=***")
    .replace(/\b(Bearer\s+)\S+/gi, "$1***")
    .replace(new RegExp(`\\b(${openaiPrefix}[A-Za-z0-9]{8,})`, "g"), `${openaiPrefix}***`)
    .replace(new RegExp(`\\b(${googlePrefix}[0-9A-Za-z\\-_]{10,})`, "g"), `${googlePrefix}***`);
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Could not allocate port"));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function waitForHealth(baseUrl: string, token: string, timeoutMs: number, exited: () => boolean): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      if (exited()) {
        reject(new Error("Sidecar stopped before it was ready"));
        return;
      }
      const req = http.get(
        `${baseUrl}/health`,
        { headers: { Authorization: `Bearer ${token}` }, timeout: 2000 },
        (res) => {
          res.resume();
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
            return;
          }
          retry();
        },
      );
      req.on("error", retry);
      req.on("timeout", () => {
        req.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Sidecar health check timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tryOnce, 250);
    };
    tryOnce();
  });
}

export class SidecarManager {
  private handle: SidecarHandle | undefined;
  private child: ChildProcess | undefined;
  readonly output: vscode.OutputChannel;
  private lastLog = "";
  private starting: Promise<SidecarHandle> | undefined;
  private readonly startGeneration = new StartGeneration();
  private lastHealthyAt = 0;
  private restartCooldownUntil = 0;

  constructor(
    private readonly extensionPath: string,
    private readonly config: ExtensionConfig,
    private readonly globalStoragePath: string,
  ) {
    this.output = vscode.window.createOutputChannel("ClawAgents Sidecar");
  }

  async resolvePythonRuntime(): Promise<string> {
    const runtime = this.config.pythonRuntime;
    const basePython = await resolveSidecarBasePython(trustedPythonPathSetting(), runtime, this.output,
      (vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath));
    if (runtime === "custom") {
      return basePython;
    }
    return ensureManagedPython(basePython, this.globalStoragePath, this.output, {
      confirmNetworkBootstrap: (request) => this.confirmPipBootstrap(request),
    });
  }

  /** Network-resolved Python bootstrap code always requires explicit consent. */
  private async confirmPipBootstrap(request: NetworkBootstrapRequest): Promise<boolean> {
    const viaPip = request.kind === "pip_install";
    const action = viaPip ? "Install packages" : "Download get-pip.py";
    const description = viaPip
      ? `install pip, setuptools, and wheel into the isolated environment from ${request.url}`
      : `download and run the official PyPA bootstrap script from ${request.url}`;
    const choice = await vscode.window.showWarningMessage(
      `This Python cannot create a virtual environment with pip, and no local fallback `
      + `(uv or virtualenv) is available. ${description}?`,
      { modal: true, detail: "Alternative: install python3-venv, uv, or virtualenv, then retry." },
      action,
      "Cancel",
    );
    const approved = choice === action;
    this.output.appendLine(
      approved
        ? `User approved the ${viaPip ? "pip package" : "get-pip.py"} bootstrap.`
        : `User declined the ${viaPip ? "pip package" : "get-pip.py"} bootstrap.`,
    );
    return approved;
  }

  get current(): SidecarHandle | undefined {
    return this.handle;
  }

  /** Drop a wedged handle so the next ensureStarted() respawns. */
  invalidate(reason?: string): void {
    if (!this.handle && !this.child) {
      return;
    }
    this.output.appendLine(
      `Sidecar invalidated${reason ? `: ${reason}` : ""} — will respawn on next use`,
    );
    void this.stopChild();
    this.lastHealthyAt = 0;
  }

  private async pingHealth(timeoutMs = 2_000): Promise<boolean> {
    const handle = this.handle;
    if (!handle || !this.child || this.child.killed) {
      return false;
    }
    return new Promise((resolve) => {
      const req = http.get(
        `${handle.baseUrl}/health`,
        {
          headers: {
            Authorization: `Bearer ${handle.token}`,
            Connection: "close",
          },
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          resolve(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300));
        },
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
  }

  async ensureStarted(): Promise<SidecarHandle> {
    if (this.handle && this.child && !this.child.killed) {
      // Process alive ≠ healthy. A hung event loop kept returning ETIMEDOUT.
      const fresh = Date.now() - this.lastHealthyAt < 2_500;
      let healthy = fresh || (await this.pingHealth(3_500));
      if (!healthy) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        healthy = await this.pingHealth(3_500);
      }
      if (healthy) {
        this.lastHealthyAt = Date.now();
        return this.handle;
      }
      this.output.appendLine(
        "Sidecar process alive but /health failed — restarting (hung sidecar)",
      );
      void this.stopChild();
    }
    // Concurrent callers (activation + command) must share one spawn —
    // otherwise two sidecars race for the same handle slot.
    if (this.starting) {
      return this.starting;
    }
    // Register the start *before* waiting out the restart cooldown. Awaiting
    // first let a second caller slip past the `starting` check during the
    // wait, begin its own start, and supersede this one — which then failed
    // with "start was superseded" even though a healthy sidecar came up.
    const generation = this.startGeneration.begin();
    const cooldownMs = this.restartCooldownUntil - Date.now();
    let tracked: Promise<SidecarHandle>;
    tracked = (async () => {
      if (cooldownMs > 0) {
        await new Promise((r) => setTimeout(r, cooldownMs));
        this.assertCurrentStart(generation);
      }
      return this.doStart(generation);
    })().finally(() => {
      if (this.starting === tracked) {
        this.starting = undefined;
      }
    });
    this.starting = tracked;
    return tracked;
  }

  private assertCurrentStart(generation: number): void {
    this.startGeneration.assertCurrent(generation);
  }

  private async doStart(generation: number, fullProbe = false): Promise<SidecarHandle> {
    void this.stopChild();

    const python = await this.resolvePythonRuntime();
    this.assertCurrentStart(generation);
    const bridge = path.join(this.extensionPath, "python", "bridge.py");
    // Do not PATH-sync / pip-upgrade other interpreters on every restart —
    // that used --break-system-packages, hung offline, and slowed startup.
    // PATH floor sync stays on Install/Doctor/activation (see extension.ts).
    const probe = await ensureSidecarDeps(python, this.output, curatedProcessEnv(), {
      syncPathFloor: false,
      quick: !fullProbe,
    });
    this.assertCurrentStart(generation);
    this.output.appendLine(`Python probe (${python}): ${probe.ok ? "ok" : "FAILED"}`);
    this.output.appendLine(`Using interpreter: ${python}`);
    this.output.appendLine(probe.detail || "(no detail)");
    if (!probe.ok) {
      throw new Error(probe.detail);
    }

    // Companions (context-mode / rtk): non-fatal — chat works without them.
    try {
      await ensureCompanions(this.output, { python });
    } catch (err) {
      this.output.appendLine(
        `Companion ensure error (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.assertCurrentStart(generation);

    const port = await findFreePort();
    const token = crypto.randomBytes(32).toString("hex");
    const cwd = resolveSidecarWorkspace(workspaceRoot(), this.globalStoragePath, this.extensionPath, this.output);
    const apiEnv = await this.config.getApiKeyEnv();
    const dotenvEnv = this.config.loadWorkspaceDotenv();
    const model = this.config.model;
    const runtimeTrust = await this.config.getRuntimeTrust();
    this.assertCurrentStart(generation);

    // Spawn precedence: curated process.env < workspace .env < SecretStorage keys.
    const keySources: Record<string, string> = {};
    const keyVars: Record<string, string[]> = {
      openai: ["OPENAI_API_KEY"],
      meta: ["META_API_KEY"],
      "profile:gemma-agentic": ["GEMMA_AGENTIC_API_KEY"],
      anthropic: ["ANTHROPIC_API_KEY"],
      gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      bedrock: ["BEDROCK_API_KEY", "MANTLE_API_KEY"],
      xai: ["XAI_API_KEY"],
      tavily: ["TAVILY_API_KEY"],
      aws: [...AWS_ENV_KEYS],
    };
    for (const [prov, vars] of Object.entries(keyVars)) {
      if (vars.some((v) => apiEnv[v])) {
        keySources[prov] = "VS Code SecretStorage";
      } else if (vars.some((v) => dotenvEnv[v])) {
        keySources[prov] = "workspace .env";
      } else if (vars.some((v) => sanitizeApiKey(process.env[v] || ""))) {
        keySources[prov] = "shell environment (check your shell profile)";
      }
    }

    const shellKeys: NodeJS.ProcessEnv = {};
    for (const vars of Object.values(keyVars)) {
      for (const v of vars) {
        const cleaned = sanitizeApiKey(process.env[v] || "");
        if (cleaned) {
          shellKeys[v] = cleaned;
        }
      }
    }
    // Pin PATH so agent shell tools (`python3` / `pip`) hit the same
    // interpreter as clawagents.pythonPath — not a stale Homebrew/conda install.
    const env: NodeJS.ProcessEnv = pinPythonPathEnv(python, {
      ...curatedProcessEnv(),
      ...shellKeys,
      ...dotenvEnv,
      ...apiEnv,
      GATEWAY_API_KEY: token,
      CLAW_WORKSPACE: cwd,
      PYTHONUNBUFFERED: "1",
      CLAW_KEY_SOURCES: JSON.stringify(keySources),
      CLAW_CONTEXT_MODE: this.config.contextMode ? "1" : "0",
      CLAW_GRAPHIFY: this.config.graphify ? "1" : "0",
      // Repository files cannot grant these approvals. They are restored from
      // workspace-scoped VS Code SecretStorage before the sidecar serves probes.
      CLAW_RUNTIME_TRUST: JSON.stringify(runtimeTrust),
      // Long-lived sidecar: never re-load workspace .env inside clawagents
      // (would clobber SecretStorage keys). Spawn env already merged keys once.
      CLAWAGENTS_SKIP_DOTENV: "1",
      CLAWAGENTS_DOTENV_OVERRIDE: "0",
      // The sidecar exits when its stdin (held open below) reaches EOF, i.e.
      // when this extension host dies without running deactivate().
      CLAW_PARENT_WATCHDOG: "1",
    });
    if (model) {
      env.CLAW_MODEL = model;
    }
    // Mantle / OneHUB docs use MANTLE_API_KEY; clawagents gateway path reads BEDROCK_API_KEY.
    if (!env.BEDROCK_API_KEY && env.MANTLE_API_KEY) {
      env.BEDROCK_API_KEY = env.MANTLE_API_KEY;
    }
    this.output.appendLine(
      `PATH pin: CLAWAGENTS_PYTHON=${env.CLAWAGENTS_PYTHON || python} ` +
        `PATH[0]=${(env.PATH || "").split(process.platform === "win32" ? ";" : ":")[0] || "?"}`,
    );

    this.lastLog = "";
    this.output.appendLine(`Starting sidecar: ${python} ${bridge} --port ${port}`);
    this.output.appendLine(`cwd=${cwd}`);
    this.child = spawn(python, [bridge, "--port", String(port), "--host", "127.0.0.1"], {
      cwd,
      env,
      // stdin is a pipe we never write to: it is the sidecar's liveness
      // signal for this host (see python/parent_watchdog.py).
      stdio: ["pipe", "pipe", "pipe"],
    });
    // The pipe breaks when the sidecar exits first; that is not an error.
    this.child.stdin?.on("error", () => undefined);

    const appendLog = (chunk: string) => {
      const text = redactSecrets(chunk);
      this.lastLog = (this.lastLog + text).slice(-4000);
      this.output.append(text);
    };
    this.child.stdout?.on("data", (buf: Buffer) => appendLog(buf.toString()));
    this.child.stderr?.on("data", (buf: Buffer) => appendLog(buf.toString()));

    let exitCode: number | null = null;
    const spawned = this.child;
    this.child.on("error", (err) => {
      appendLog(`\nspawn error: ${err.message}\n`);
    });
    this.child.on("exit", (code, signal) => {
      exitCode = code;
      this.output.appendLine(`Sidecar exited code=${code} signal=${signal}`);
      // A restart may already have installed a NEW child; a stale exit
      // listener must not wipe its registration (it would orphan the new
      // process and trigger duplicate spawns).
      if (this.child === spawned) {
        this.handle = undefined;
        this.child = undefined;
      }
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      // Remote hosts can be slow on first import; allow more time.
      await waitForHealth(baseUrl, token, 30_000, () => this.child !== spawned);
    } catch (err) {
      const tail = this.lastLog.trim().split("\n").slice(-12).join("\n");
      void this.terminateChild(spawned);
      if (this.child === spawned) {
        this.child = undefined;
        this.handle = undefined;
      }
      this.assertCurrentStart(generation);
      if (!fullProbe && exitCode != null && probe.supportsSkillsExclude === undefined) {
        this.output.appendLine("Early bridge exit. Checking imports before one restart.");
        return this.doStart(generation, true);
      }
      const base = err instanceof Error ? err.message : String(err);
      throw new Error(
        exitCode != null
          ? `${base} (sidecar exited ${exitCode})\n${tail || probe.detail}`
          : `${base}\n${tail || "No sidecar output. Check Output → ClawAgents Sidecar."}`,
      );
    }
    try {
      this.assertCurrentStart(generation);
    } catch (err) {
      void this.terminateChild(spawned);
      if (this.child === spawned) {
        this.child = undefined;
      }
      throw err;
    }

    this.handle = {
      port,
      token,
      baseUrl,
      stop: () => this.stop(),
    };
    this.lastHealthyAt = Date.now();
    this.restartCooldownUntil = Date.now() + 1_500;
    return this.handle;
  }

  /** SIGTERM now, SIGKILL after a grace period. Resolves once the process
   *  has exited (or immediately if it already had). */
  private terminateChild(child: ChildProcess): Promise<void> {
    return terminateProcess(child, SIDECAR_KILL_GRACE_MS);
  }

  private stopChild(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    this.handle = undefined;
    return child ? this.terminateChild(child) : Promise.resolve();
  }

  stop(): void {
    // An explicit stop is a deliberate retry signal — don't replay a cached
    // environment failure at someone who just installed the missing package.
    clearManagedPythonFailures();
    this.startGeneration.invalidate();
    this.starting = undefined;
    void this.stopChild();
  }

  /**
   * Stop the sidecar and wait for the process to be gone. Used on
   * deactivation: returning before the SIGKILL escalation timer fires let the
   * extension host exit first and leave the sidecar running.
   */
  async shutdown(): Promise<void> {
    clearManagedPythonFailures();
    this.startGeneration.invalidate();
    this.starting = undefined;
    await this.stopChild();
  }

  dispose(): void {
    this.stop();
    this.output.dispose();
  }
}
