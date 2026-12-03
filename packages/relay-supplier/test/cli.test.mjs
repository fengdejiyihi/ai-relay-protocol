import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { blockingChecks, CliError, deliverSecret, fallbackSecretPath, loadConfig, login, parseArgs, relayUrl, SecretConflictError, writeSecretToFile } from "../relay-supplier.mjs";

process.env.RELAY_SUPPLIER_HOME = mkdtempSync(join(tmpdir(), "relay-supplier-home-"));

const SECRET = "whsec_test$&$1secret";
const tmp = () => mkdtempSync(join(tmpdir(), "relay-supplier-"));
const mode = (p) => statSync(p).mode & 0o777;

/** 收集这段时间写到标准错误的内容（CLI 的进度都打在这里）。 */
async function captureStderr(fn) {
  const orig = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = (chunk, ...rest) => {
    out += String(chunk);
    return typeof rest.at(-1) === "function" ? (rest.at(-1)(), true) : true;
  };
  try {
    const value = await fn();
    return { value, out };
  } finally {
    process.stderr.write = orig;
  }
}

describe("parseArgs", () => {
  it("命令、带值参数和开关", () => {
    assert.deepEqual(parseArgs(["up", "--config", "a.json", "--no-submit", "--json", "--resave"]), {
      command: "up",
      flags: { config: "a.json", "no-submit": true, json: true, resave: true },
    });
    assert.deepEqual(parseArgs([]), { command: "help", flags: {} });
  });
  it("缺值、裸参数报用法错误（退出码 2）", () => {
    assert.throws(() => parseArgs(["up", "--config"]), (e) => e instanceof CliError && e.exitCode === 2);
    assert.throws(() => parseArgs(["up", "extra"]), (e) => e instanceof CliError && e.exitCode === 2);
  });
});

describe("writeSecretToFile", () => {
  it("新建的文件权限 600，secret 里的 $ 原样写", () => {
    const f = join(tmp(), "sub", ".env");
    assert.deepEqual(writeSecretToFile(f, "RELAY_SECRET", SECRET), { file: f, mode: 0o600 });
    assert.equal(readFileSync(f, "utf8"), `RELAY_SECRET=${SECRET}\n`);
    assert.equal(mode(f), 0o600);
  });
  it("已有这一行（空值或占位）就替换，重复的几行都换（dotenv 以最后一行为准），别的行和原权限不变", () => {
    const f = join(tmp(), ".env");
    writeFileSync(f, "A=1\nexport RELAY_SECRET=\nB=2\nRELAY_SECRET=changeme");
    chmodSync(f, 0o640);
    assert.deepEqual(writeSecretToFile(f, "RELAY_SECRET", SECRET), { file: f, mode: 0o640 });
    assert.equal(readFileSync(f, "utf8"), `A=1\nRELAY_SECRET=${SECRET}\nB=2\nRELAY_SECRET=${SECRET}`);
    assert.equal(mode(f), 0o640);
  });
  it("没有这一行就追加，补上缺的换行；前缀相同的别的变量不受影响", () => {
    const f = join(tmp(), ".env");
    writeFileSync(f, "RELAY_SECRET_OLD=x");
    writeSecretToFile(f, "RELAY_SECRET", SECRET);
    assert.equal(readFileSync(f, "utf8"), `RELAY_SECRET_OLD=x\nRELAY_SECRET=${SECRET}\n`);
  });
  it("已经是别的真 secret（同一服务上另一个产品的）：不覆盖，抛 SecretConflictError；文档里的 whsec_dev 占位照常替换；值一样的照常", () => {
    const f = join(tmp(), ".env");
    const other = `whsec_${"A".repeat(43)}`;
    writeFileSync(f, `RELAY_SECRET="${other}"\n`);
    assert.throws(() => writeSecretToFile(f, "RELAY_SECRET", SECRET), (e) => e instanceof SecretConflictError && !e.message.includes(other));
    assert.equal(readFileSync(f, "utf8"), `RELAY_SECRET="${other}"\n`);
    writeFileSync(f, "RELAY_SECRET=whsec_dev\n");
    writeSecretToFile(f, "RELAY_SECRET", SECRET);
    assert.equal(readFileSync(f, "utf8"), `RELAY_SECRET=${SECRET}\n`);
    writeFileSync(f, `RELAY_SECRET=${SECRET}\n`);
    writeSecretToFile(f, "RELAY_SECRET", SECRET);
    assert.equal(readFileSync(f, "utf8"), `RELAY_SECRET=${SECRET}\n`);
  });
  it("符号链接：写到它指向的文件，链接还是链接", () => {
    const dir = tmp();
    const target = join(dir, "shared.env");
    writeFileSync(target, "A=1\n");
    const link = join(dir, ".env");
    symlinkSync(target, link);
    assert.equal(writeSecretToFile(link, "RELAY_SECRET", SECRET).file, realpathSync(target));
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(readFileSync(target, "utf8"), `A=1\nRELAY_SECRET=${SECRET}\n`);
  });
  it("指向还没建的文件的符号链接：建出目标文件（600），链接不动", () => {
    const dir = tmp();
    const target = join(dir, "shared", "relay.env");
    const link = join(dir, ".env");
    symlinkSync(target, link);
    writeSecretToFile(link, "RELAY_SECRET", SECRET);
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(readFileSync(target, "utf8"), `RELAY_SECRET=${SECRET}\n`);
    assert.equal(mode(target), 0o600);
  });
});

describe("deliverSecret", () => {
  it("先落兜底文件再交给命令（命令跑的时候兜底已在）；交出后删掉兜底；命令从标准输入读到不带换行的 secret；不打印", async () => {
    const dir = tmp();
    const out = join(dir, "got");
    const sid = `sup_${Date.now()}a`;
    const fb = fallbackSecretPath(sid);
    const cfg = { base: dir, secretVar: "RELAY_SECRET", secretCommand: `test -f ${JSON.stringify(fb)} && cat > ${JSON.stringify(out)}` };
    const { value, out: stderr } = await captureStderr(() => deliverSecret(cfg, sid, SECRET));
    assert.deepEqual(value, { delivered: true, where: ["交给了 secret.command"] });
    assert.equal(readFileSync(out, "utf8"), SECRET);
    assert.ok(!existsSync(fb));
    assert.ok(!stderr.includes(SECRET));
  });
  it("文件写不了、命令失败：secret 留在本机配置目录的兜底文件（600），不在项目目录、不打印", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "not-a-dir"), "");
    const sid = `sup_${Date.now()}b`;
    const cfg = { base: dir, secretVar: "RELAY_SECRET", secretFile: join(dir, "not-a-dir", "x"), secretCommand: "exit 7" };
    const { value, out } = await captureStderr(() => deliverSecret(cfg, sid, SECRET));
    const fb = fallbackSecretPath(sid);
    assert.equal(value.delivered, false);
    assert.equal(value.fallback, fb);
    assert.ok(fb.startsWith(process.env.RELAY_SUPPLIER_HOME));
    assert.equal(readFileSync(fb, "utf8"), `RELAY_SECRET=${SECRET}\n`);
    assert.equal(mode(fb), 0o600);
    assert.match(out, /退出码 7/);
    assert.ok(!out.includes(SECRET) && !value.where.join("").includes(SECRET));
  });
  it("已有文件别人也能读：照写，但提醒改权限", async () => {
    const dir = tmp();
    const f = join(dir, ".env");
    writeFileSync(f, "A=1\n");
    chmodSync(f, 0o644);
    const { value, out } = await captureStderr(() => deliverSecret({ base: dir, secretVar: "RELAY_SECRET", secretFile: f }, `sup_${Date.now()}c`, SECRET));
    assert.equal(value.delivered, true);
    assert.match(out, /其他用户也能读（权限 0644）/);
  });
});

describe("loadConfig", () => {
  it("相对路径按配置文件所在目录解析，relay 去掉末尾斜杠", () => {
    const dir = tmp();
    const p = join(dir, "relay.json");
    writeFileSync(
      p,
      JSON.stringify({
        relay: "https://r.example.com/",
        supplier: { name: "n", description: "d", endpoint_url: "https://e", contact_name: "c", contact_email: "a@b.c" },
        manifest: "m.json",
        secret: { file: ".env" },
      }),
    );
    const cfg = loadConfig(p);
    assert.equal(cfg.relay, "https://r.example.com");
    assert.equal(cfg.manifestPath, join(dir, "m.json"));
    assert.equal(cfg.secretFile, join(dir, ".env"));
    assert.equal(cfg.secretVar, "RELAY_SECRET");
  });
  it("缺字段、变量名不合法报用法错误", () => {
    const dir = tmp();
    const p = join(dir, "relay.json");
    writeFileSync(p, JSON.stringify({ supplier: { name: "n" }, manifest: "m.json" }));
    assert.throws(() => loadConfig(p), (e) => e.exitCode === 2 && /description/.test(e.message));
    writeFileSync(p, JSON.stringify({ supplier_id: "sup_1", manifest: "m.json", secret: { var: "A-B" } }));
    assert.throws(() => loadConfig(p), (e) => e.exitCode === 2 && /环境变量名/.test(e.message));
    assert.throws(() => loadConfig(join(dir, "none.json")), (e) => e.exitCode === 2);
  });
});

describe("relayUrl", () => {
  it("要 https；只有本机联调可以 http；去掉末尾斜杠", () => {
    assert.equal(relayUrl("https://r.example.com//"), "https://r.example.com");
    assert.equal(relayUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
    assert.equal(relayUrl("http://localhost:3000"), "http://localhost:3000");
    assert.equal(relayUrl(undefined), "https://relay.newbeeai.online");
    for (const bad of ["http://r.example.com", "ftp://x", "不是地址", "http://127.0.0.1.evil.com"]) {
      assert.throws(() => relayUrl(bad), (e) => e instanceof CliError && e.exitCode === 2, bad);
    }
  });
});

describe("blockingChecks", () => {
  it("失败的、没测到的下单和绑定都挡；别的未测和警告不挡", () => {
    const report = {
      checks: [
        { id: "auth.ok", status: "pass" },
        { id: "auth.wrong_secret", status: "fail" },
        { id: "invoke.book", status: "skip" },
        { id: "binding.verify", status: "skip" },
        { id: "cancel.book", status: "skip" },
        { id: "schema.x", status: "warn" },
      ],
    };
    assert.deepEqual(
      blockingChecks(report).map((c) => c.id),
      ["auth.wrong_secret", "invoke.book", "binding.verify"],
    );
    assert.deepEqual(blockingChecks(null), []);
  });
});

describe("login（短码授权）", () => {
  let server;
  let relay;
  const seen = [];
  let polls = 0;
  before(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        seen.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/listing/device") {
          res.end(JSON.stringify({ device_code: "dc_secret", user_code: "BCDF-GHJK", verification_uri_complete: `${relay}/listing/authorize?code=BCDF-GHJK`, expires_in: 600, interval: 5 }));
          return;
        }
        assert.equal(JSON.parse(body).device_code, "dc_secret");
        polls++;
        res.statusCode = polls < 3 ? 400 : 200;
        if (polls === 1) res.end(JSON.stringify({ error: "slow_down", interval: 10 }));
        else if (polls === 2) res.end(JSON.stringify({ error: "authorization_pending" }));
        else res.end(JSON.stringify({ access_token: "rlt_token_value", token_type: "Bearer", expires_in: 7776000, scope: "listing" }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    relay = `http://127.0.0.1:${server.address().port}`;
    process.env.RELAY_SUPPLIER_HOME = tmp();
  });
  after(() => server.close());

  it("打印链接和短码，等到同意后把令牌存成 600 文件，不打印令牌和 device_code", async () => {
    let code;
    const { value, out } = await captureStderr(() => login(relay, { pollMs: 5, onCode: (c) => (code = c) }));
    assert.equal(value, "rlt_token_value");
    assert.equal(code, "BCDF-GHJK");
    assert.match(out, /BCDF-GHJK/);
    assert.ok(!out.includes("rlt_token_value") && !out.includes("dc_secret"));
    const store = join(process.env.RELAY_SUPPLIER_HOME, "tokens.json");
    assert.equal(mode(store), 0o600);
    assert.equal(JSON.parse(readFileSync(store, "utf8"))[relay].token, "rlt_token_value");
    assert.equal(polls, 3);
    assert.ok(existsSync(store));
  });
});
