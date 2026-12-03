#!/usr/bin/env node
// relay-supplier：一条命令把产品上架到 AI Relay（开通供给方、存清单、在线验收、提交、查上线状态），不用进网页。
// 零依赖，Node 20 以上。也可以直接下载单文件用：curl -fsSL https://relay.newbeeai.online/relay-supplier.mjs -o relay-supplier.mjs
//
// 规矩：签名 secret 只写进 relay.json 里指定的文件，或交给指定的命令（从标准输入读），绝不打印到终端。
// 上架令牌存在 ~/.config/relay-supplier/tokens.json（权限 600），或者用环境变量 RELAY_LISTING_TOKEN。
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
const DEFAULT_RELAY = "https://relay.newbeeai.online";

const HELP = `relay-supplier ${VERSION}：不进网页把产品上架到 AI Relay

用法：
  relay-supplier up [--config relay.json]      一次做完：授权 → 开通 → 写 secret → 存清单 → 在线验收 → 提交 → 看状态
  relay-supplier login [--relay 地址]          只做授权（打开链接、核对短码、点同意）
  relay-supplier status [--config relay.json]  看上线状态
  relay-supplier logout [--relay 地址]         删掉本机存的上架令牌（网页上的吊销在「上架授权」页）
  relay-supplier init [--config relay.json]    写一份 relay.json 模板

up 的选项：
  --config 路径        配置文件，默认 ./relay.json
  --relay 地址         Relay 地址，默认取配置里的 relay，再默认 ${DEFAULT_RELAY}
  --binding-code 码    需要账号绑定的供给方：测试买家刚生成的绑定码
  --no-submit          验收全绿后不提交
  --resave             清单和最新版本一样也另存一版（被驳回、但清单不用改时用，比如驳回原因是服务没开）
  --json               最后在标准输出打一行 JSON 结果（进度始终打在标准错误）

退出码：0 成功（已上线 / 已提交审核 / 审核中），1 出错，2 用法或配置不对，3 secret 已交出、要部署后再跑一次，4 被驳回、要改了再跑。`;

const TEMPLATE = {
  relay: DEFAULT_RELAY,
  supplier: {
    name: "产品名（1–100 字）",
    description: "一句话介绍（1–200 字）",
    endpoint_url: "https://your-product.example.com/relay",
    contact_name: "联系人",
    contact_email: "收审核结果的邮箱",
    kind: "individual",
  },
  manifest: "relay/manifest.json",
  sample_inputs: "relay/sample-inputs.json",
  secret: { file: ".env", var: "RELAY_SECRET" },
  deploy: "",
};

// ───────────── 小工具 ─────────────

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

const log = (msg) => process.stderr.write(`${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw new CliError(`看不懂的参数：${a}`, 2);
    const key = a.slice(2);
    if (["no-submit", "json", "help", "resave"].includes(key)) flags[key] = true;
    else {
      const v = rest[++i];
      if (v === undefined) throw new CliError(`--${key} 后面要跟一个值`, 2);
      flags[key] = v;
    }
  }
  return { command, flags };
}

function readJsonFile(path, what) {
  if (!existsSync(path)) throw new CliError(`找不到${what}：${path}`, 2);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new CliError(`${what}不是合法的 JSON（${path}）：${err.message}`, 2);
  }
}

/** 原子写：先写临时文件再改名，中途断了不会留下半个文件。mode 不给时沿用原文件的权限（没有原文件按系统默认）。 */
function writeFileAtomic(path, text, mode) {
  const keep = mode ?? (existsSync(path) ? statSync(path).mode & 0o777 : undefined);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text, keep === undefined ? undefined : { mode: keep & 0o700 });
    if (keep !== undefined) chmodSync(tmp, keep);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // 临时文件没建成
    }
    throw err;
  }
}

// ───────────── 配置 ─────────────

/** Relay 地址：去掉末尾斜杠；令牌走 Authorization 头，除了本机联调一律要 https。 */
export function relayUrl(value) {
  const raw = String(value || DEFAULT_RELAY).replace(/\/+$/, "");
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError(`Relay 地址不对：${raw}`, 2);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new CliError(`Relay 地址要用 https：${raw}`, 2);
  return raw;
}

export function loadConfig(path) {
  const config = readJsonFile(path, "配置文件");
  const base = dirname(resolve(path));
  const s = config.supplier ?? {};
  const missing = ["name", "description", "endpoint_url", "contact_name", "contact_email"].filter((k) => typeof s[k] !== "string" || !s[k].trim());
  if (!config.supplier_id && missing.length) throw new CliError(`relay.json 的 supplier 缺这些字段：${missing.join("、")}`, 2);
  if (typeof config.manifest !== "string") throw new CliError("relay.json 缺 manifest（清单 JSON 文件的路径）", 2);
  const secret = config.secret ?? {};
  if (secret.file !== undefined && typeof secret.file !== "string") throw new CliError("secret.file 应是文件路径", 2);
  if (secret.command !== undefined && typeof secret.command !== "string") throw new CliError("secret.command 应是一条命令", 2);
  if (secret.var !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret.var)) throw new CliError("secret.var 应是环境变量名，比如 RELAY_SECRET", 2);
  return {
    raw: config,
    path: resolve(path),
    relay: relayUrl(config.relay),
    supplier: s,
    supplierId: typeof config.supplier_id === "string" ? config.supplier_id : undefined,
    manifestPath: resolve(base, config.manifest),
    inputsPath: typeof config.sample_inputs === "string" ? resolve(base, config.sample_inputs) : undefined,
    secretFile: secret.file ? resolve(base, secret.file) : undefined,
    secretVar: secret.var || "RELAY_SECRET",
    secretCommand: secret.command || undefined,
    deploy: typeof config.deploy === "string" && config.deploy.trim() ? config.deploy : undefined,
    base,
  };
}

/** 改 relay.json 里的几个键（值是 undefined 的删掉），别的原样保留。写不了只提示，不中断。 */
function updateConfig(cfg, patch) {
  try {
    const raw = readJsonFile(cfg.path, "配置文件");
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete raw[k];
      else raw[k] = v;
    }
    writeFileAtomic(cfg.path, `${JSON.stringify(raw, null, 2)}\n`);
    Object.assign(cfg.raw, patch);
    return true;
  } catch (err) {
    log(`${cfg.path} 没能更新（${err.message}），请手动改：${JSON.stringify(patch)}`);
    return false;
  }
}

// ───────────── secret ─────────────

export class SecretConflictError extends Error {}

/** Relay 发的 secret 的样子：whsec_ + 32 字节 base64url（43 位）。文档里的 whsec_dev 之类占位不算。 */
const REAL_SECRET_RE = /^whsec_[A-Za-z0-9_-]{43}$/;

/** 实际要写的文件：符号链接写到它指向的地方（指向的文件还没建也一样），不把链接本身换掉。 */
function writeTarget(file) {
  try {
    if (!lstatSync(file).isSymbolicLink()) return file;
  } catch {
    return file;
  }
  return existsSync(file) ? realpathSync(file) : resolve(dirname(file), readlinkSync(file));
}

/**
 * 把 VAR=secret 写进 env 文件：有这一行就替换（重复的几行都换），没有就追加；新建的文件权限 600。
 * 已有的文件原地写（符号链接写到它指向的文件），属主、权限、硬链接都不变：改名替换会把链接变成普通文件、sudo 下变成 root 的，
 * 服务就读不到了。这一行已经是别的真 secret 时不覆盖（多半是同一个服务上另一个产品的），抛 SecretConflictError；
 * 文档里的 whsec_dev 这类占位照常替换。返回实际写的文件和它的权限。
 */
export function writeSecretToFile(file, varName, secret) {
  const line = `${varName}=${secret}`;
  const target = writeTarget(file);
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, `${line}\n`, 0o600);
    return { file: target, mode: 0o600 };
  }
  const text = readFileSync(target, "utf8");
  const re = new RegExp(`^(?:export[ \\t]+)?${varName}=(.*)$`, "gm");
  const values = [...text.matchAll(re)].map((m) => m[1].trim().replace(/^(["'])(.*)\1$/, "$2"));
  if (values.some((v) => REAL_SECRET_RE.test(v) && v !== secret)) {
    throw new SecretConflictError(`${file} 里已经有 ${varName}=whsec_…（多半是别的产品的 secret），没有覆盖`);
  }
  // 用函数替换：secret 里万一有 $& 之类也原样写。
  const next = values.length ? text.replace(re, () => line) : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
  writeFileSync(target, next);
  return { file: target, mode: statSync(target).mode & 0o777 };
}

/** 文件在 git 仓库里却没被忽略：提醒别提交（不是仓库、没装 git 都不管）。 */
function warnIfTracked(file) {
  const r = spawnSync("git", ["check-ignore", "-q", file], { cwd: dirname(file), stdio: "ignore" });
  if (r.status === 1) log(`注意：${file} 没在 .gitignore 里，别把它提交到仓库`);
}

/** 子进程的标准输出也转到标准错误：--json 时标准输出只有最后那一行，命令回显的东西也不混进结果。 */
function runShell(command, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, { shell: true, stdio: [opts.input === undefined ? "inherit" : "pipe", 2, 2], cwd: opts.cwd });
    child.on("error", reject);
    child.on("exit", (code) => resolvePromise(code ?? 1));
    if (opts.input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

function configDir() {
  return process.env.RELAY_SUPPLIER_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "relay-supplier");
}

/** 兜底存放处：在本机配置目录里（目录 700、文件 600），不在项目目录，不会被 git add 带走。 */
export function fallbackSecretPath(supplierId) {
  return join(configDir(), "secrets", `${supplierId}.env`);
}

/**
 * 交出 secret（只有这一次）。先落兜底文件，再按配置交给文件和命令：交给命令时 Ctrl-C、命令卡住、进程被杀，secret 都还在兜底文件里。
 * 至少交出一处就删掉兜底文件；一处都没交出就留着它，返回 delivered=false。兜底和配置都失败才报错，请人去网页后台轮换。
 * 全程不打印 secret；命令从标准输入读，不带换行（有的密钥管理会把换行也存进去）。
 */
export async function deliverSecret(cfg, supplierId, secret) {
  let fallback;
  try {
    fallback = fallbackSecretPath(supplierId);
    mkdirSync(dirname(fallback), { recursive: true, mode: 0o700 });
    writeFileAtomic(fallback, `${cfg.secretVar}=${secret}\n`, 0o600);
  } catch (err) {
    fallback = undefined;
    log(`兜底文件写不了（${err.message}），直接按配置交出`);
  }
  const where = [];
  if (cfg.secretFile) {
    try {
      const w = writeSecretToFile(cfg.secretFile, cfg.secretVar, secret);
      where.push(`写进了 ${w.file}（${cfg.secretVar}=…）`);
      if (process.platform !== "win32" && w.mode & 0o004) log(`注意：${w.file} 其他用户也能读（权限 ${w.mode.toString(8).padStart(4, "0")}），里面有签名 secret，建议改成 600 或 640`);
      warnIfTracked(w.file);
    } catch (err) {
      log(err instanceof SecretConflictError ? `${err.message}。换一个 secret.var，或确认后手动替换。` : `写 ${cfg.secretFile} 失败：${err.message}`);
    }
  }
  if (cfg.secretCommand) {
    try {
      const code = await runShell(cfg.secretCommand, { input: secret, cwd: cfg.base });
      if (code === 0) where.push("交给了 secret.command");
      else log(`secret.command 退出码 ${code}，没交出去`);
    } catch (err) {
      log(`secret.command 没能运行：${err.message}`);
    }
  }
  if (where.length > 0) {
    if (fallback) {
      try {
        unlinkSync(fallback);
      } catch {
        // 删不掉不要紧，下次跑会提醒
      }
    }
    return { delivered: true, where };
  }
  if (!fallback) throw new CliError(`secret 没地方存。供给方 ${supplierId} 已开通，请去网页后台轮换 secret 后手动配到服务上`);
  return { delivered: false, where: [`没能按配置交出，先存在 ${fallback}（权限 600，只有你能读；配到服务上后删掉）`], fallback };
}

// ───────────── 令牌 ─────────────

function tokenStorePath() {
  return join(configDir(), "tokens.json");
}

function readTokens() {
  const p = tokenStorePath();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function saveToken(relay, token, expiresIn) {
  const p = tokenStorePath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const all = readTokens();
  all[relay] = { token, expires_at: new Date(Date.now() + expiresIn * 1000).toISOString() };
  writeFileAtomic(p, `${JSON.stringify(all, null, 2)}\n`, 0o600);
}

function forgetToken(relay) {
  const all = readTokens();
  if (!(relay in all)) return false;
  delete all[relay];
  writeFileAtomic(tokenStorePath(), `${JSON.stringify(all, null, 2)}\n`, 0o600);
  return true;
}

function storedToken(relay) {
  if (process.env.RELAY_LISTING_TOKEN) return process.env.RELAY_LISTING_TOKEN;
  const t = readTokens()[relay];
  return t && Date.parse(t.expires_at) > Date.now() ? t.token : undefined;
}

// ───────────── HTTP ─────────────

export function client(relay, token) {
  return async function call(method, path, body) {
    let res;
    try {
      res = await fetch(`${relay}/v1/listing/${path}`, {
        method,
        headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw Object.assign(new CliError(`连不上 ${relay}：${err.cause?.code ?? err.message}`), { transient: true });
    }
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // 网关 502 / 504 之类回的是 HTML：算暂时的。
      throw Object.assign(new CliError(`${relay} 回了 HTTP ${res.status}，不是 JSON`), { transient: res.status >= 500 });
    }
    return { status: res.status, body: json, retryAfter: Number(res.headers.get("retry-after")) || undefined };
  };
}

// 不把整个响应体打出来：开通的响应里有 secret。
const errText = (body) => (typeof body?.error === "string" ? `${body.error}：${body.error_description ?? ""}` : `${body?.error?.code ?? "error"}：${body?.error?.message ?? "没有错误说明"}`);

/**
 * 轮询用：网络断一下、网关 5xx、限流都等一会儿再试，最多 5 次，别让人白点一次同意、白跑一次验收。
 * 只给可以重复的请求用（查结果、换令牌）。
 */
async function pollCall(call, method, path, body, pollMs) {
  for (let attempt = 1; ; attempt++) {
    let wait = attempt * 3000;
    try {
      const r = await call(method, path, body);
      if (r.status === 429 && attempt < 5) wait = (r.retryAfter ?? 10) * 1000;
      else if (r.status < 500 || attempt >= 5) return r;
    } catch (err) {
      if (!(err instanceof CliError) || !err.transient || attempt >= 5) throw err;
    }
    log(`  暂时连不上或服务忙，${Math.round((pollMs ?? wait) / 1000)} 秒后重试`);
    await sleep(pollMs ?? wait);
  }
}

/** 短码授权：打印链接和短码（这两个给人看，不是秘密），轮询到同意。 */
export async function login(relay, opts = {}) {
  const call = client(relay);
  const started = await call("POST", "device", { client_name: opts.name || `relay-supplier（${hostname().slice(0, 30)}）` });
  if (started.status !== 200) throw new CliError(`申请短码失败：${errText(started.body)}`);
  const { device_code, user_code, verification_uri_complete, expires_in, interval } = started.body;
  log("");
  log(`请在已登录 Relay 的浏览器里打开：${verification_uri_complete}`);
  log(`核对短码是 ${user_code}，点「同意」。${Math.round(expires_in / 60)} 分钟内有效。`);
  log("");
  opts.onCode?.(user_code);
  let wait = Math.max(1, interval) * 1000;
  const deadline = Date.now() + expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(opts.pollMs ?? wait);
    const r = await pollCall(call, "POST", "token", { device_code }, opts.pollMs);
    if (r.status === 200) {
      saveToken(relay, r.body.access_token, r.body.expires_in);
      log(`授权好了（${r.body.scope}），令牌存在 ${tokenStorePath()}`);
      return r.body.access_token;
    }
    const e = r.body.error;
    if (e === "authorization_pending") continue;
    if (e === "slow_down") {
      wait = Math.max(wait + 5000, (r.body.interval ?? 0) * 1000);
      continue;
    }
    // 同一出口 IP 上好几个 AI 在授权（云端沙箱常见）：限流就等着，别白费人已经点过的同意。
    if (r.status === 429) {
      wait = Math.max(wait, (r.retryAfter ?? 10) * 1000);
      continue;
    }
    if (e === "access_denied") throw new CliError("你在网页上点了拒绝，没有授权");
    if (e === "expired_token") throw new CliError("短码过期了，重新跑一次");
    throw new CliError(`换令牌失败：${errText(r.body)}`);
  }
  throw new CliError("等了 10 分钟没人点同意，重新跑一次");
}

/** 有可用的令牌就用，没有或失效就走一次授权。 */
async function ensureToken(relay, opts) {
  const token = storedToken(relay);
  if (token) {
    const me = await client(relay, token)("GET", "me");
    if (me.status === 200) return { token, me: me.body };
    if (process.env.RELAY_LISTING_TOKEN && me.status === 401) throw new CliError("环境变量 RELAY_LISTING_TOKEN 里的令牌无效或过期了");
    if (me.status !== 401) throw new CliError(`查令牌失败：${errText(me.body)}`);
    forgetToken(relay);
    log("本机存的上架令牌失效了，重新授权一次。");
  }
  const fresh = await login(relay, opts);
  const me = await client(relay, fresh)("GET", "me");
  return { token: fresh, me: me.body };
}

// ───────────── up ─────────────

function printIssues(title, issues) {
  if (!issues?.length) return;
  log(title);
  for (const i of issues.slice(0, 30)) log(`  ${i.path || "/"}  ${i.message}`);
  if (issues.length > 30) log(`  …还有 ${issues.length - 30} 条`);
}

function printChecklist(status) {
  const mark = { ok: "✓", todo: "○", wait: "…", bad: "✗" };
  log(`上线状态（${status.live ? "已上线，AI 能搜到并调用" : "还没全部满足"}）：`);
  for (const i of status.checklist ?? []) log(`  ${mark[i.state] ?? "-"} ${i.label}：${i.detail}`);
  if (status.console_url) log(`后台：${status.console_url}`);
}

/** 找已有的供给方：配置里记着 id 的直接用；否则按名字找（同一账号下名字不重复）。 */
async function findSupplier(call, cfg) {
  if (cfg.supplierId) {
    const r = await call("GET", `suppliers/${cfg.supplierId}`);
    if (r.status === 200) return r.body.supplier;
    if (r.status === 403) throw new CliError(`relay.json 里的 supplier_id ${cfg.supplierId} 不归这个授权账号，或者账号已不是供给方`);
    if (r.status === 409) throw new CliError(`供给方 ${cfg.supplierId} 已注销；删掉 relay.json 里的 supplier_id 再跑会开一个新的`);
    throw new CliError(`查供给方失败：${errText(r.body)}`);
  }
  const list = await call("GET", "suppliers");
  if (list.status !== 200) throw new CliError(`列供给方失败：${errText(list.body)}`);
  const name = String(cfg.supplier.name ?? "").trim().toLowerCase();
  return list.body.suppliers.find((s) => s.status !== "closed" && s.name.trim().toLowerCase() === name);
}

/** 挡提交的检查项：失败的，以及没测到的下单和绑定（和 Relay 的「全绿」口径一样）。 */
export function blockingChecks(report) {
  return (report?.checks ?? []).filter((c) => c.status === "fail" || (c.status === "skip" && (c.id.startsWith("invoke.") || c.id === "binding.verify")));
}

async function pollConformance(call, sid, version, pollMs) {
  const deadline = Date.now() + 10 * 60_000;
  let last = "";
  while (Date.now() < deadline) {
    const r = await pollCall(call, "GET", `suppliers/${sid}/manifest/${version}/conformance`, undefined, pollMs);
    if (r.status !== 200) throw new CliError(`查验收结果失败：${errText(r.body)}`);
    const run = r.body.run;
    // 没有 run 记录（刚发起就查到旧状态不会出现；防御）：当没在跑，交给调用方按 passed 判断。
    if (!run) return r.body;
    if (run && run.status !== "running") return r.body;
    const secs = Math.round((Date.now() - Date.parse(run?.started_at ?? new Date().toISOString())) / 1000);
    const line = `  验收进行中（${secs} 秒）…`;
    if (line !== last) log(line);
    last = line;
    await sleep(pollMs ?? (r.retryAfter ?? 10) * 1000);
  }
  throw new CliError("等了 10 分钟验收还没结束，稍后用 relay-supplier status 看");
}

/** env 文件里已经有这个变量的 whsec_ 值（不看是哪一个，也不打印）。 */
function fileHasSecret(file, varName) {
  try {
    return new RegExp(`^(?:export[ \\t]+)?${varName}=["']?whsec_`, "m").test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

async function runDeploy(cfg) {
  log(`运行部署命令：${cfg.deploy}`);
  const code = await runShell(cfg.deploy, { cwd: cfg.base });
  if (code !== 0) throw new CliError(`部署命令退出码 ${code}。修好后再跑一次 relay-supplier up（会先重跑部署）`, 3);
  updateConfig(cfg, { deploy_pending: undefined });
}

export async function up(flags, opts = {}) {
  const cfg = loadConfig(flags.config || "relay.json");
  const relay = flags.relay ? relayUrl(flags.relay) : cfg.relay;
  const manifest = readJsonFile(cfg.manifestPath, "清单文件");
  const sampleInputs = cfg.inputsPath ? readJsonFile(cfg.inputsPath, "样例输入文件") : undefined;
  if (!cfg.secretFile && !cfg.secretCommand && !cfg.supplierId) {
    throw new CliError("relay.json 要先配 secret.file（写进哪个 env 文件）或 secret.command（交给哪条命令），开通时 secret 只给一次", 2);
  }

  const { token, me } = await ensureToken(relay, opts);
  const call = client(relay, token);
  const result = { relay };

  // 1. 供给方
  let supplier = await findSupplier(call, cfg);
  if (supplier) {
    log(`用已有的供给方 ${supplier.supplier_id}（${supplier.name}，${supplier.status}）`);
    if (!cfg.supplierId) {
      updateConfig(cfg, { supplier_id: supplier.supplier_id });
      // 按名字找到的：多半是网页上或上次开通的。secret 不在配置的文件里时提醒一句（服务上可能已经配好了，只提醒不拦）。
      if (cfg.secretFile && !fileHasSecret(cfg.secretFile, cfg.secretVar) && !existsSync(fallbackSecretPath(supplier.supplier_id))) {
        log(`注意：${cfg.secretFile} 里没有 ${cfg.secretVar}。这个供给方的 secret 如果没配到服务上，在线验收的签名检查会失败；secret 丢了去网页后台轮换。`);
      }
    }
    // 上次开通的 secret 没交出去（配置的位置写不了、命令失败或被打断）：这次按配置再交一次，交出去才往下走。
    const fallback = fallbackSecretPath(supplier.supplier_id);
    if (existsSync(fallback)) {
      const line = readFileSync(fallback, "utf8").split("\n").find((l) => l.includes("="));
      const pending = line?.slice(line.indexOf("=") + 1).trim();
      if (pending) {
        log(`上次开通的 secret 还没交出去（在 ${fallback}），这次按配置再交一次`);
        const again = await deliverSecret(cfg, supplier.supplier_id, pending);
        if (!again.delivered) {
          throw new CliError(`secret 还是没能交给配置的位置（在 ${again.fallback}）。改好 relay.json 的 secret 配置后再跑；不要把这个文件的内容贴到对话里`);
        }
        log(`签名 secret ${again.where.join("；")}。没有打印出来。`);
        if (!cfg.deploy) {
          log("下一步：部署或重启你的服务让它读到新 secret，然后再跑一次 relay-supplier up。");
          return { ...result, supplier_id: supplier.supplier_id, next: "deploy", exitCode: 3 };
        }
        updateConfig(cfg, { deploy_pending: true });
      }
    }
    if (cfg.raw.deploy_pending === true) {
      if (cfg.deploy) {
        log("上次开通后部署没跑成功，先重跑部署。");
        await runDeploy(cfg);
      } else updateConfig(cfg, { deploy_pending: undefined });
    }
  } else {
    const body = { ...cfg.supplier };
    if (body.self_operated && !me.can_self_operate) {
      throw new CliError("relay.json 要开平台自营，但这个令牌不能开（要管理员账号，并在同意页勾「允许开平台自营」）。relay-supplier logout 后重新授权", 2);
    }
    const r = await call("POST", "suppliers", body);
    // 只要响应里有 secret 就当开通成功、马上交出去：不管状态码，也绝不把这个响应体打出来。
    if (typeof r.body?.secret !== "string") {
      if (r.status === 409 && r.body.error?.code === "name_taken" && r.body.error.supplier_id) {
        throw new CliError(`账号下已有同名供给方 ${r.body.error.supplier_id}，但 secret 不在本机。把这个 id 写进 relay.json 的 supplier_id，secret 去网页后台轮换`);
      }
      if (r.body.error?.fields) for (const [k, v] of Object.entries(r.body.error.fields)) log(`  supplier.${k}：${v}`);
      throw new CliError(`开通失败：${errText(r.body)}`, r.status === 400 ? 2 : 1);
    }
    supplier = { supplier_id: r.body.supplier_id, name: r.body.name, status: r.body.status };
    // 先交 secret（只有这一次），再记 id。
    const delivered = await deliverSecret(cfg, supplier.supplier_id, r.body.secret);
    log(`开通了供给方 ${supplier.supplier_id}。签名 secret ${delivered.where.join("；")}。没有打印出来。`);
    if (updateConfig(cfg, { supplier_id: supplier.supplier_id, ...(cfg.deploy ? { deploy_pending: true } : {}) })) log(`supplier_id 已记进 ${cfg.path}`);
    result.created = true;
    result.supplier_id = supplier.supplier_id;
    if (!delivered.delivered) {
      throw new CliError(`secret 没能交给配置的位置，在 ${delivered.fallback}。手动配到服务上（变量 ${cfg.secretVar}），部署后再跑一次 relay-supplier up`);
    }
    if (!cfg.deploy) {
      log("下一步：部署或重启你的服务让它读到新 secret，然后再跑一次 relay-supplier up（会接着存清单、验收、提交）。");
      return { ...result, next: "deploy", exitCode: 3 };
    }
    await runDeploy(cfg);
  }
  const sid = supplier.supplier_id;
  result.supplier_id = sid;

  // 2. 清单：一样的不另存。--resave 只在最新版本被驳回时另存一版（草稿另存会让在跑的验收作废，审核中、已上线的会多出一样的版本）。
  const put = (skip) => call("PUT", `suppliers/${sid}/manifest`, { manifest, sample_inputs: sampleInputs ?? null, skip_if_same: skip });
  let saved = await put(true);
  if (flags.resave && saved.status === 200 && saved.body.unchanged) {
    if (saved.body.status === "rejected") saved = await put(false);
    else log(`--resave 只对被驳回的版本有用，第 ${saved.body.version} 版是 ${saved.body.status}，没另存`);
  }
  if (saved.status === 422) {
    printIssues("清单有错：", saved.body.errors);
    printIssues("样例输入有错：", saved.body.input_issues);
    throw new CliError("清单没保存，按上面的位置改");
  }
  if (saved.status !== 200) throw new CliError(`保存清单失败：${errText(saved.body)}`);
  printIssues("平台规则（不挡保存，挡提交）：", saved.body.policy_errors);
  const version = saved.body.version;
  const vstatus = saved.body.status;
  log(saved.body.unchanged ? `清单和第 ${version} 版一样，没另存（${vstatus}）` : `清单存为第 ${version} 版草稿`);
  result.version = version;

  if (vstatus === "active" || vstatus === "pending_review" || vstatus === "rejected") {
    const st = await call("GET", `suppliers/${sid}`);
    if (st.status === 200) printChecklist(st.body);
    if (vstatus === "rejected") {
      const v = st.body?.versions?.find((x) => x.version === version);
      log(`第 ${version} 版被驳回：${v?.review_note ?? "没写原因"}。改清单后再跑；清单不用改的（比如驳回原因是服务没开）加 --resave。`);
      return { ...result, state: "rejected", exitCode: 4 };
    }
    log(vstatus === "active" ? `第 ${version} 版已经是线上版本` : `第 ${version} 版在审核中，结果会发到联系邮箱`);
    return { ...result, state: vstatus, live: st.body?.live === true, exitCode: 0 };
  }

  // 3. 在线验收：这一版已经全绿（不管是哪次、在哪跑的）就不再跑；否则发起或等在跑的那次。
  const before = await pollCall(call, "GET", `suppliers/${sid}/manifest/${version}/conformance`, undefined, opts.pollMs);
  let conf = before.body;
  if (before.status !== 200) throw new CliError(`查验收结果失败：${errText(before.body)}`);
  if (conf.passed !== true || conf.run?.status === "running") {
    if (conf.run?.status !== "running") {
      log(`开始在线验收第 ${version} 版（Relay 会真的调你的端点，每个动作下一单测试单，不计费）`);
      const started = await call("POST", `suppliers/${sid}/manifest/${version}/conformance`, flags["binding-code"] ? { binding_code: flags["binding-code"] } : {});
      const already = started.status === 409 && started.body.error?.code === "already_running";
      if (started.status !== 202 && !already) throw new CliError(`发起验收失败：${errText(started.body)}`);
      if (already) log("这一版的验收已经在跑了，等它的结果");
    }
    conf = await pollConformance(call, sid, version, opts.pollMs);
  }
  // 提交看的是清单版本上的结果（conf.passed），不是最近一次 run：上次跑丢了、但这一版之前已经全绿的照样能提交。
  if (conf.passed !== true) {
    if (conf.run?.status === "failed") throw new CliError(`验收没跑成：${conf.run.message}。再跑一次 relay-supplier up`);
    log("在线验收有红项：");
    for (const c of blockingChecks(conf.report)) log(`  ✗ ${c.id}  ${c.detail ?? c.title ?? ""}`);
    throw new CliError("改好代码或清单（改清单要重新跑 up 存一版），部署后再跑一次");
  }
  log(`第 ${version} 版在线验收全绿`);

  // 4. 提交
  if (flags["no-submit"]) return { ...result, state: "green", exitCode: 0 };
  const sub = await call("POST", `suppliers/${sid}/manifest/${version}/submit`);
  if (sub.status !== 200) throw new CliError(`提交失败：${errText(sub.body)}`);
  log(sub.body.message);
  const st = await call("GET", `suppliers/${sid}`);
  if (st.status === 200) printChecklist(st.body);
  // active 是这一版上线了；live 是 AI 真能搜到（还要看余额、暂停等，见上线状态）。
  return { ...result, state: sub.body.launched ? "active" : "pending_review", live: st.body?.live === true, exitCode: 0 };
}

async function status(flags) {
  const cfg = loadConfig(flags.config || "relay.json");
  const relay = flags.relay ? relayUrl(flags.relay) : cfg.relay;
  if (!cfg.supplierId) throw new CliError("relay.json 里还没有 supplier_id，先跑 relay-supplier up", 2);
  const { token } = await ensureToken(relay, {});
  const r = await client(relay, token)("GET", `suppliers/${cfg.supplierId}`);
  if (r.status !== 200) throw new CliError(`查状态失败：${errText(r.body)}`);
  printChecklist(r.body);
  return { relay, supplier_id: cfg.supplierId, live: r.body.live, exitCode: 0 };
}

export async function main(argv = process.argv.slice(2), opts = {}) {
  const { command, flags } = parseArgs(argv);
  if (flags.help || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  let out;
  if (command === "init") {
    const path = resolve(flags.config || "relay.json");
    if (existsSync(path)) throw new CliError(`${path} 已经有了，不覆盖`, 2);
    writeFileSync(path, `${JSON.stringify(TEMPLATE, null, 2)}\n`);
    log(`写好了 ${path}，改成你的产品信息；记得把 secret.file 指向服务读的 env 文件，并别把它提交到仓库`);
    return 0;
  } else if (command === "login") {
    const relay = relayUrl(flags.relay);
    await login(relay, { ...opts, name: flags.name });
    return 0;
  } else if (command === "logout") {
    const relay = relayUrl(flags.relay);
    log(forgetToken(relay) ? "删掉了本机存的令牌。要彻底作废请在网页「上架授权」页吊销。" : "本机没有存这个 Relay 的令牌");
    return 0;
  } else if (command === "up") out = await up(flags, opts);
  else if (command === "status") out = await status(flags);
  else throw new CliError(`没有这个命令：${command}。relay-supplier help 看用法`, 2);
  if (flags.json) process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.exitCode;
}

/** 直接运行（node 这个文件、npm/pnpm 的 bin 链接、软链接目录里）时才跑 main；被 import 时不跑。两边都解析到真实路径再比。 */
function invokedDirectly() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log(err instanceof CliError ? err.message : `出错了：${err?.stack ?? err}`);
      process.exit(err instanceof CliError ? err.exitCode : 1);
    },
  );
}
