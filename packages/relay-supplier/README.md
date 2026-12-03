# relay-supplier

一条命令把产品上架到 [AI Relay](https://relay.newbeeai.online)：短码授权、开通供给方、写 secret、存清单、在线验收、提交、看上线状态，不用进网页后台。零依赖单文件，Node 20 以上。

## 拿到它

还没发 npm，直接从 Relay 下载（默认地址就是你下载的那个 Relay）：

```sh
curl -fsSL https://relay.newbeeai.online/relay-supplier.mjs -o relay-supplier.mjs
node relay-supplier.mjs help
```

## 用法

```sh
node relay-supplier.mjs init   # 写 relay.json 模板，改成你的产品信息
node relay-supplier.mjs up     # 一次做完；重跑安全
```

`relay.json`（可以提交到仓库，里面没有秘密）：

```json
{
  "relay": "https://relay.newbeeai.online",
  "supplier": {
    "name": "产品名",
    "description": "一句话介绍",
    "endpoint_url": "https://your-product.example.com/relay",
    "contact_name": "联系人",
    "contact_email": "收审核结果的邮箱",
    "kind": "individual"
  },
  "manifest": "relay/manifest.json",
  "sample_inputs": "relay/sample-inputs.json",
  "secret": { "file": ".env", "var": "RELAY_SECRET" },
  "deploy": ""
}
```

- 第一次跑会在终端打出一个链接和短码：在已登录 Relay 的浏览器里打开、核对短码、点同意。上架令牌存在 `~/.config/relay-supplier/tokens.json`（权限 600），90 天有效，可在 Relay 的「上架授权」页吊销。CI 里用环境变量 `RELAY_LISTING_TOKEN`。
- 签名 secret 只在开通时给一次：按 `secret.file` 写进 env 文件（有这一行就替换，没有就追加；新建的权限 600，已有的原地写、权限不变；已经是别的 `whsec_` 值时不覆盖），或按 `secret.command` 从标准输入交给一条命令（不带换行）。交出去之前先在 `~/.config/relay-supplier/secrets/` 落一份 600 的兜底，交出去后删掉。**绝不打印。**
- 开通得到的 `supplier_id` 写回 `relay.json`，之后再跑都用它。
- 清单和最新版本一样时不另存；这一版已经验收全绿就不再跑验收。

- 配了 `deploy` 的，开通后自动跑；失败了下次 `up` 会先重跑。

退出码：0 已上线或已提交审核；1 出错；2 用法或配置不对；3 刚开通、部署后再跑（或部署命令失败）；4 被驳回（清单不用改时加 `--resave`）。

完整说明见[上架接口](https://relay.newbeeai.online/docs/listing-api)。
