// up 的各个分支，对着一个假的 /v1/listing/* 跑（真实服务端的端到端在 apps/relay/test/pg/listing-cli.test.ts）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, describe, it } from "node:test";
import { CliError, up, VERSION } from "../relay-supplier.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "relay-supplier.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "relay-supplier-up-"));
process.env.RELAY_SUPPLIER_HOME = tmp();

/** 假 Relay：routes 按「方法 路径」给出 [状态码, 响应体]，可以是函数（按调用次数变）；记下每个请求。 */
let routes = {};
const hits = [];
let server;
let relay;

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const path = req.url.replace(/^\/v1\/listing\//, "");
      const key = `${req.method} ${path}`;
      const body = raw ? JSON.parse(raw) : undefined;
      hits.push({ key, body, auth: req.headers.authorization });
      let route = routes[key];
      if (typeof route === "function") route = route(body, req.headers.authorization);
      const [status, payload] = route ?? [404, { error: { code: "not_found", message: key } }];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  relay = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  hits.length = 0;
  routes = {};
  process.env.RELAY_LISTING_TOKEN = "rlt_env";
});

function project(extra = {}) {
  const dir = tmp();
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ rsp: "1.0" }));
  writeFileSync(join(dir, "relay.json"), JSON.stringify({ relay, supplier_id: "sup_1", manifest: "manifest.json", secret: { file: ".env" }, ...extra }));
  return dir;
}

async function run(dir, flags = {}) {
  const orig = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = (chunk) => ((out += String(chunk)), true);
  try {
    const result = await up({ config: join(dir, "relay.json"), ...flags }, { pollMs: 1 }).catch((e) => {
      if (e instanceof CliError) return e;
      throw e;
    });
    return { result, out };
  } finally {
    process.stderr.write = orig;
  }
}

const sequence = (...steps) => {
  let i = 0;
  return () => steps[Math.min(i++, steps.length - 1)];
};

function baseRoutes(over = {}) {
  routes = {
    "GET me": [200, { can_self_operate: false }],
    "GET suppliers/sup_1": [200, { supplier: { supplier_id: "sup_1", name: "店", status: "active" }, live: true, checklist: [], versions: [{ version: 1, status: "rejected", review_note: "服务没开" }] }],
    "POST suppliers/sup_1/manifest/2/submit": [200, { submitted: true, launched: false, message: "已提交审核" }],
    ...over,
  };
}

const keys = () => hits.map((h) => h.key);

describe("up", () => {
  it("这一版之前已经全绿、但最近一次 run 跑丢了（failed）：不卡住，照样提交", async () => {
    baseRoutes({
      "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 2, status: "draft" }],
      "GET suppliers/sup_1/manifest/2/conformance": [200, { passed: true, run: { status: "failed", message: "服务重启" } }],
    });
    const { result } = await run(project());
    assert.deepEqual({ state: result.state, exitCode: result.exitCode }, { state: "pending_review", exitCode: 0 });
    assert.ok(keys().includes("POST suppliers/sup_1/manifest/2/submit"));
    assert.ok(!keys().includes("POST suppliers/sup_1/manifest/2/conformance"));
  });

  it("没全绿、上次 run 失败：重新发起；发起时撞上 409 already_running 就等那一次的结果", async () => {
    baseRoutes({
      "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 2, status: "draft" }],
      "GET suppliers/sup_1/manifest/2/conformance": sequence(
        [200, { passed: null, run: { status: "failed", message: "服务重启" } }],
        [200, { passed: null, run: { status: "running", started_at: new Date().toISOString() } }],
        [200, { passed: true, run: { status: "done", passed: true } }],
      ),
      "POST suppliers/sup_1/manifest/2/conformance": [409, { run_id: "lcr_1", status: "running", error: { code: "already_running", message: "在跑" } }],
    });
    const { result, out } = await run(project());
    assert.equal(result.exitCode, 0);
    assert.match(out, /已经在跑了/);
    assert.equal(keys().filter((k) => k === "POST suppliers/sup_1/manifest/2/conformance").length, 1);
  });

  it("发起验收回别的 409（比如 not_draft）：报错退出，不空等", async () => {
    baseRoutes({
      "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 2, status: "draft" }],
      "GET suppliers/sup_1/manifest/2/conformance": [200, { passed: null, run: null }],
      "POST suppliers/sup_1/manifest/2/conformance": [409, { error: { code: "not_draft", message: "已提交" } }],
    });
    const { result } = await run(project());
    assert.ok(result instanceof CliError && /not_draft/.test(result.message));
  });

  it("被驳回、清单没变：不带 --resave 退出码 4 不另存；带 --resave 才另存一版（skip_if_same=false）", async () => {
    const put = (body) => (body.skip_if_same ? [200, { saved: false, unchanged: true, version: 1, status: "rejected" }] : [200, { saved: true, unchanged: false, version: 2, status: "draft" }]);
    baseRoutes({
      "PUT suppliers/sup_1/manifest": put,
      "GET suppliers/sup_1/manifest/2/conformance": [200, { passed: true, run: { status: "done" } }],
    });
    const dir = project();
    const first = await run(dir);
    assert.equal(first.result.exitCode, 4);
    assert.match(first.out, /服务没开/);
    assert.deepEqual(hits.filter((h) => h.key.startsWith("PUT")).map((h) => h.body.skip_if_same), [true]);

    hits.length = 0;
    const second = await run(dir, { resave: true });
    assert.equal(second.result.exitCode, 0);
    assert.deepEqual(hits.filter((h) => h.key.startsWith("PUT")).map((h) => h.body.skip_if_same), [true, false]);
  });

  it("--resave 遇到审核中 / 草稿：不另存（会多出一样的版本、让在跑的验收作废）", async () => {
    baseRoutes({ "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 1, status: "pending_review" }] });
    const { result, out } = await run(project(), { resave: true });
    assert.equal(result.state, "pending_review");
    assert.match(out, /--resave 只对被驳回的版本有用/);
    assert.equal(hits.filter((h) => h.key.startsWith("PUT")).length, 1);
  });

  it("上次开通后部署命令失败：再跑先重跑部署，成功后清掉 deploy_pending", async () => {
    baseRoutes({ "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 1, status: "pending_review" }] });
    const dir = project({ deploy: "echo deployed >> deploy.log", deploy_pending: true });
    const { result } = await run(dir);
    assert.equal(result.exitCode, 0);
    assert.equal(readFileSync(join(dir, "deploy.log"), "utf8"), "deployed\n");
    assert.equal(JSON.parse(readFileSync(join(dir, "relay.json"), "utf8")).deploy_pending, undefined);

    hits.length = 0;
    const failing = project({ deploy: "exit 5", deploy_pending: true });
    const again = await run(failing);
    assert.ok(again.result instanceof CliError && again.result.exitCode === 3);
    assert.equal(JSON.parse(readFileSync(join(failing, "relay.json"), "utf8")).deploy_pending, true);
    // 部署没成功就不往下存清单、验收。
    assert.ok(!keys().some((k) => k.startsWith("PUT")));
  });

  it("开通：响应里有 secret 就交出去，不管状态码；交不出去时不部署，secret 留在兜底文件，supplier_id 和 deploy_pending 记下", async () => {
    delete process.env.RELAY_LISTING_TOKEN;
    const home = tmp();
    process.env.RELAY_SUPPLIER_HOME = home;
    writeFileSync(join(home, "tokens.json"), JSON.stringify({ [relay]: { token: "rlt_stored", expires_at: "2999-01-01T00:00:00Z" } }));
    baseRoutes({
      "GET suppliers": [200, { suppliers: [] }],
      "POST suppliers": [200, { supplier_id: "sup_new", name: "新店", status: "pending", secret: "whsec_new_secret" }],
    });
    const dir = tmp();
    writeFileSync(join(dir, "manifest.json"), "{}");
    writeFileSync(join(dir, "not-a-dir"), "");
    writeFileSync(
      join(dir, "relay.json"),
      JSON.stringify({
        relay,
        supplier: { name: "新店", description: "d", endpoint_url: "https://e.example.com/relay", contact_name: "c", contact_email: "a@b.c" },
        manifest: "manifest.json",
        secret: { file: "not-a-dir/.env" },
        deploy: "touch deployed",
      }),
    );
    const { result, out } = await run(dir);
    assert.ok(result instanceof CliError && result.exitCode === 1);
    assert.ok(!out.includes("whsec_new_secret") && !result.message.includes("whsec_new_secret"));
    assert.ok(!existsSync(join(dir, "deployed")));
    const saved = JSON.parse(readFileSync(join(dir, "relay.json"), "utf8"));
    assert.equal(saved.supplier_id, "sup_new");
    assert.equal(saved.deploy_pending, true);
    assert.equal(readFileSync(join(home, "secrets", "sup_new.env"), "utf8"), "RELAY_SECRET=whsec_new_secret\n");
    assert.ok(hits.every((h) => h.auth === "Bearer rlt_stored"));
  });

  it("上次开通的 secret 留在兜底文件：这次按配置再交一次，交出去后删掉兜底，停下等部署（退出码 3），不往下验收", async () => {
    const home = tmp();
    process.env.RELAY_SUPPLIER_HOME = home;
    baseRoutes({ "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 1, status: "pending_review" }] });
    const fb = join(home, "secrets", "sup_1.env");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(fb, "RELAY_SECRET=whsec_pending_value\n", { mode: 0o600 });
    const dir = project();
    const { result, out } = await run(dir);
    assert.equal(result.exitCode, 3);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), "RELAY_SECRET=whsec_pending_value\n");
    assert.ok(!existsSync(fb));
    assert.ok(!out.includes("whsec_pending_value"));
    assert.ok(!keys().some((k) => k.startsWith("PUT")));
    // 再跑：兜底没了，正常往下。
    const again = await run(dir);
    assert.equal(again.result.state, "pending_review");
  });

  it("兜底文件里的 secret 还是交不出去：报错停下，不验收", async () => {
    const home = tmp();
    process.env.RELAY_SUPPLIER_HOME = home;
    baseRoutes({ "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 1, status: "draft" }] });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(home, "secrets"), { recursive: true });
    writeFileSync(join(home, "secrets", "sup_1.env"), "RELAY_SECRET=whsec_pending_value\n", { mode: 0o600 });
    const dir = project({ secret: { command: "exit 9" } });
    const { result, out } = await run(dir);
    assert.ok(result instanceof CliError && result.exitCode === 1);
    assert.ok(!out.includes("whsec_pending_value") && !result.message.includes("whsec_pending_value"));
    assert.ok(existsSync(join(home, "secrets", "sup_1.env")));
    assert.ok(!keys().some((k) => k.startsWith("PUT")));
  });

  it("本机存的令牌失效（401）：清掉重新走短码授权，换到新令牌接着做", async () => {
    delete process.env.RELAY_LISTING_TOKEN;
    const home = tmp();
    process.env.RELAY_SUPPLIER_HOME = home;
    writeFileSync(join(home, "tokens.json"), JSON.stringify({ [relay]: { token: "rlt_old", expires_at: "2999-01-01T00:00:00Z" } }));
    baseRoutes({
      "GET me": (_b, auth) => (auth === "Bearer rlt_new" ? [200, { can_self_operate: false }] : [401, { error: { code: "unauthorized", message: "失效" } }]),
      "POST device": [200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri_complete: `${relay}/listing/authorize?code=BCDF-GHJK`, expires_in: 600, interval: 5 }],
      "POST token": [200, { access_token: "rlt_new", token_type: "Bearer", expires_in: 7776000, scope: "listing" }],
      "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 1, status: "active" }],
    });
    const { result, out } = await run(project());
    assert.equal(result.state, "active");
    assert.match(out, /失效了，重新授权/);
    assert.ok(!out.includes("rlt_new") && !out.includes("rlt_old"));
    assert.equal(JSON.parse(readFileSync(join(home, "tokens.json"), "utf8"))[relay].token, "rlt_new");
  });

  it("查验收结果时网关 502、限流 429：重试，不白跑", async () => {
    baseRoutes({
      "PUT suppliers/sup_1/manifest": [200, { saved: false, unchanged: true, version: 2, status: "draft" }],
      "GET suppliers/sup_1/manifest/2/conformance": sequence([502, {}], [429, { error: { code: "rate_limited", message: "慢点" } }], [200, { passed: true, run: { status: "done" } }]),
    });
    const { result } = await run(project());
    assert.equal(result.exitCode, 0);
  });
});

describe("login 限流", () => {
  it("换令牌持续被限流（同一出口 IP 上好几个在授权）：一直等到换到，不白费人点过的同意", async () => {
    delete process.env.RELAY_LISTING_TOKEN;
    process.env.RELAY_SUPPLIER_HOME = tmp();
    let n = 0;
    routes = {
      "POST device": [200, { device_code: "dc", user_code: "BCDF-GHJK", verification_uri_complete: `${relay}/x`, expires_in: 600, interval: 5 }],
      "POST token": () => (++n <= 12 ? [429, { error: { code: "rate_limited", message: "慢点" } }] : [200, { access_token: "rlt_after_429", token_type: "Bearer", expires_in: 100, scope: "listing" }]),
    };
    const { login } = await import("../relay-supplier.mjs");
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = () => true;
    try {
      assert.equal(await login(relay, { pollMs: 1 }), "rlt_after_429");
    } finally {
      process.stderr.write = orig;
    }
    assert.equal(n, 13);
  });
});

describe("直接运行", () => {
  it("经软链接（npm / pnpm 的 bin、软链接目录）启动也真的跑", () => {
    const link = join(tmp(), "relay-supplier");
    symlinkSync(CLI, link);
    assert.equal(execFileSync(process.execPath, [link, "--version"], { encoding: "utf8" }).trim(), VERSION);
    assert.equal(execFileSync(process.execPath, [CLI, "--version"], { encoding: "utf8" }).trim(), VERSION);
  });
});
