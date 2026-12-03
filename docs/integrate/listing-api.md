# 上架接口：不进网页完成开通、验收和提交

给帮产品接入 AI Relay 的编码 AI 用。端点部署好以后，注册供给方、保存清单、在线验收、提交审核这几步都可以直接调接口，不用登录网页后台、不用手贴清单。人只需要做一件事：在手机或电脑上打开一个链接，核对短码，点「同意」。

接口地址：`https://relay.newbeeai.online/v1/listing/…`，请求和响应都是 JSON。下面的例子用 `$RELAY` 代表 `https://relay.newbeeai.online`。

## 规矩（先读）

- **签名 secret 只返回一次，不要打印。** 开通供给方的响应里有 `secret`（`whsec_` 开头）。直接写进用户指定的文件（比如服务器上的 `.env` 的 `RELAY_SECRET=`），或交给用户给的命令；不要输出到对话、终端日志、提交记录里。丢了只能请用户在网页后台轮换。
- **上架令牌也是秘密。** `rlt_` 开头，90 天有效。存在用户指定的地方（比如 `~/.config/relay/listing-token`，权限 600），不要打印、不要提交到仓库。用户可以在「上架授权」页（`$RELAY/settings/listing`）随时吊销。
- **令牌能做的只有这些**：开通供给方、保存清单草稿和样例输入、跑在线验收、提交审核、查上线状态，只限同意授权的那个账号名下的供给方。充值、改费率、轮换 secret、注销供给方都不能做，要用户在网页上做。
- **还是要人审核。** 提交以后普通供给方进审核队列，管理员一般 1 个工作日内处理。只有平台自营的供给方（Relay 自家产品，管理员账号授权时单独勾选）验收全绿后直接上线。

## 第 1 步：申请短码，请用户点同意

```sh
curl -s -X POST $RELAY/v1/listing/device -H 'content-type: application/json' \
  -d '{"client_name":"Claude Code（帮 XX 产品上架）"}'
```

```json
{
  "device_code": "…只给你自己用，别给人看…",
  "user_code": "BCDF-GHJK",
  "verification_uri": "https://relay.newbeeai.online/listing/authorize",
  "verification_uri_complete": "https://relay.newbeeai.online/listing/authorize?code=BCDF-GHJK",
  "expires_in": 600,
  "interval": 5
}
```

把 `verification_uri_complete` 和 `user_code` 发给用户：「打开这个链接（没登录先用手机号登录），核对短码是 BCDF-GHJK，点同意」。`client_name` 会显示在同意页上，写清楚你是谁、要干什么。

然后每 `interval` 秒换一次令牌，最多等 `expires_in` 秒：

```sh
curl -s -X POST $RELAY/v1/listing/token -H 'content-type: application/json' \
  -d '{"device_code":"<上一步的 device_code>"}'
```

| 响应 | 意思 | 怎么办 |
|---|---|---|
| `200 {"access_token":"rlt_…","token_type":"Bearer","expires_in":7776000,"scope":"listing"}` | 用户同意了 | 存好令牌，进第 2 步 |
| `400 {"error":"authorization_pending"}` | 用户还没点 | 隔 `interval` 秒再换 |
| `400 {"error":"slow_down","interval":10}` | 换得太快 | 按返回的 `interval` 放慢 |
| `400 {"error":"access_denied"}` | 用户点了拒绝 | 停下，问用户 |
| `400 {"error":"expired_token"}` | 10 分钟过了 | 重新申请短码 |
| `400 {"error":"invalid_grant"}` | device_code 不对，或者已经换过了（只能换一次） | 重新申请短码 |

之后所有请求带 `Authorization: Bearer rlt_…`。令牌无效、过期、被吊销都回 `401`，重新走第 1 步。`GET $RELAY/v1/listing/me` 看令牌状态（过期时间、能不能开平台自营）。

## 第 2 步：开通供给方

账号已经有这个产品的供给方（`GET /v1/listing/suppliers` 能看到），跳过这一步，用已有的 `supplier_id`。新产品才开新的，规则同[一个账号接多个产品](README.md#一个账号接多个产品)。

```sh
curl -s -X POST $RELAY/v1/listing/suppliers -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{
  "name": "产品名（1–100 字）",
  "description": "一句话介绍（1–200 字）",
  "endpoint_url": "https://your-product.example.com/relay",
  "contact_name": "联系人",
  "contact_email": "收审核结果的邮箱",
  "contact_phone": "可选",
  "kind": "individual"
}'
```

`kind` 是 `individual`（个人开发者）或 `business`（商家），不传按个人开发者。成功回 `201`：

```json
{ "supplier_id": "sup_…", "name": "…", "status": "pending", "self_operated": false, "secret": "whsec_…", "secret_notice": "…", "console_url": "…" }
```

**马上把 `secret` 写进用户指定的文件，再部署或重启你的端点让它生效。** 推荐的写法是让处理响应的那段脚本直接写文件，不让 secret 经过对话：

```sh
curl -s … | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);if(!r.secret){console.error(s);process.exit(1)}require("fs").appendFileSync(process.argv[1],`RELAY_SECRET=${r.secret}\n`,{mode:0o600});console.log(r.supplier_id)})' /path/to/.env
```

| 错误 | 意思 |
|---|---|
| `400 invalid_input`，`error.fields` 按字段给原因 | 改了再开 |
| `409 name_taken`，带 `error.supplier_id` | 账号下已有同名供给方（多半是上次开通的响应丢了）。用这个 id 继续；secret 丢了请用户在网页后台轮换 |
| `409 limit` | 一个账号最多 10 个供给方（含已注销的） |
| `409 self_operated_limit` | 平台自营的另有上限：一个账号最多 50 个（含已注销的） |

## 第 3 步：保存清单和样例输入

```sh
curl -s -X PUT $RELAY/v1/listing/suppliers/$SID/manifest -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d "{\"manifest\": $(cat manifest.json), \"sample_inputs\": $(cat sample-inputs.json)}"
```

`sample_inputs` 是 `{ 动作名: 输入对象 }`，每个动作一份，在线验收要用（键的顺序就是执行顺序）。规则和网页一样：最新版本是草稿就原地改，否则另存一个新版本。

- `200 {"saved":true,"version":1,"created":true,"warnings":[…],"policy_errors":[…]}`：存好了。`policy_errors` 不挡保存，但挡提交，先改掉。
- `422 {"saved":false,"errors":[…],"input_issues":[…]}`：没存。每条带 `path`（JSON Pointer）和 `message`，按它改。

清单格式见 [L1](l1.md) 和 [JSON Schema](../../packages/protocol/schemas/manifest.json)。L0（从 OpenAPI 导入）的供给方不能用这个接口改清单，回 `409 l0_supplier`。

## 第 4 步：在线验收

端点部署好、secret 配上之后再跑。Relay 用真签名调用你的端点，每个动作真的下一单（订单号 `ord_cf` 开头，不计费），一次最长 4 分钟，所以是先发起、再查结果：

```sh
curl -s -X POST $RELAY/v1/listing/suppliers/$SID/manifest/1/conformance -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{}'
# 202 {"run_id":"lcr_…","status":"running","poll_url":"…","retry_after":10}

curl -s $RELAY/v1/listing/suppliers/$SID/manifest/1/conformance -H "authorization: Bearer $TOKEN"
```

需要账号绑定的供给方，发起时带 `{"binding_code":"测试买家刚生成的绑定码"}`。

每 10 秒查一次，直到 `run.status` 不是 `running`：

- `run.status = "done"`、`passed = true`：全绿，进第 5 步。
- `run.status = "done"`、`passed = false`：看 `report.checks` 里 `status` 是 `fail` 的项（`detail` 写了原因），改代码或清单再跑。改了清单要重新保存（第 3 步）。
- `run.status = "failed"`：这次没跑成，`run.message` 写了原因（比如服务重启），直接再发起一次。

同一个版本同时只能跑一个，在跑时再发起回 `409 already_running`（带同一个 `poll_url`）。每个账号每小时最多发起 30 次。

## 第 5 步：提交

```sh
curl -s -X POST $RELAY/v1/listing/suppliers/$SID/manifest/1/submit -H "authorization: Bearer $TOKEN"
```

- 普通供给方：`200 {"submitted":true,"launched":false}`，进审核队列，结果发到联系邮箱。
- 平台自营：`200 {"submitted":true,"launched":true}`，已经上线。
- `409`：`error.code` 是 `not_green`（验收还没全绿）、`endpoint_mismatch`（验收测的端点和清单里的不一样，重跑验收）、`policy`（清单有不符合平台规则的地方）、`already_pending`（已有版本在审核中）、`not_draft`（这个版本已经提交过）。

## 第 6 步：查上线状态

```sh
curl -s $RELAY/v1/listing/suppliers/$SID -H "authorization: Bearer $TOKEN"
```

`live: true` 才算用户的 AI 能搜到并调用。`checklist` 是后台首页「上线状态」的 5 项（接口可达、在线验收、审核、可用额度、能被搜到），每项有 `state`（`ok` / `todo` / `wait` / `bad`）和 `detail`；`versions` 是各版本的状态和驳回原因。审核要等人，隔几个小时查一次就行，别高频轮询。

## 平台自营（只给 Relay 自家产品）

管理员账号在同意页勾选「允许开平台自营」，换到的令牌（`scope` 里有 `listing:self_operated`）才能：开通时传 `"self_operated": true`，以及让自营供给方验收全绿后提交时直接上线。少一个条件都回 `403 self_operated_not_allowed`；账号之后不再是管理员，令牌也随之失去这个权限。

## 错误和限制

错误统一是 `{"error":{"code":"…","message":"…"}}`（第 1 步换令牌按 RFC 8628 是 `{"error":"…"}`）。

| 状态码 | code | 意思 |
|---|---|---|
| 400 | `invalid_input` | 请求体或参数不对 |
| 401 | `unauthorized` | 令牌无效、过期或已吊销 |
| 403 | `forbidden` | 供给方不归这个账号，或者账号已不是供给方 |
| 403 | `self_operated_not_allowed` | 见上面「平台自营」 |
| 404 | `not_found` | 没有这个清单版本 |
| 409 | `closed` 等 | 供给方已注销，或者状态不允许（见各步） |
| 413 | `payload_too_large` | 请求体超过 512 KB（清单本身上限 128 KB） |
| 429 | `rate_limited` | 每个账号每分钟 120 次；按 `retry-after` 等 |
