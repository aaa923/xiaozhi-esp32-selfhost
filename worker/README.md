# 小智问答路由 · Cloudflare Workers 版

> 已部署：`https://qa.example.com`（账号、KV id、管理口令见 `DEPLOYED.md`）。
> 下面的步骤是首次部署流程，日常改代码只需要 `npx wrangler deploy`。

把固定问答表放到 Cloudflare 上，免费跑，**电脑关机也不影响**。
板子不直接连这里，是**小智服务端**来调用它。

```
ESP32 ──ws──> xiaozhi-server（云主机/常开机器）
                    └─ LLM ──> https://你的地址/v1/chat/completions
                                    ├ 命中 → 直接返回固定答案
                                    └ 未命中 → 转免费大模型
```

## 一、部署（5 条命令）

```bash
cd worker
npm install

npx wrangler login                  # 浏览器授权一次，以后不用
npx wrangler kv namespace create QA # 把输出的 id 填进 wrangler.toml
npx wrangler secret put ADMIN_TOKEN # 自己定一个强口令，管理问答表用
npx wrangler secret put UPSTREAM_KEY # 智谱等免费模型的 Key，可留空
npx wrangler deploy
```

> `wrangler.toml` 里的 KV id 已经填好（见 `DEPLOYED.md`）。只有换账号或换命名空间时才需要重新创建并替换。

部署成功会打印地址，形如 `https://xiaozhi-qa.<你的子域>.workers.dev`。

## 二、把问答表传上去

三种方式，任选：

1. **网页改**（推荐）：浏览器打开 `https://你的地址/admin`，填 `ADMIN_TOKEN`，点「读取」→ 改 JSON → 「保存」。手机上也能用。
2. **命令行传**：
   ```bash
   npm run put-table        # 把上一级的 qa.json 传上去
   ```
3. **不传也行**：代码里内置了一份 7 条的默认表，未写 KV 时用它。

保存后本机 isolate 立刻生效，其它节点最长约 60 秒同步（KV 最终一致）。

## 三、让小智服务端指过来

`data/.config.yaml`：

```yaml
selected_module:
  LLM: QAProxy

LLM:
  QAProxy:
    type: openai
    model_name: qa-router
    url: https://xiaozhi-qa.xxx.workers.dev/v1
    api_key: any        # 随便填，Worker 不校验
```

改完 `docker restart xiaozhi-esp32-server`。

## 四、验证

```bash
curl https://你的地址/health
# {"status":"ok","version":"1.0.0","qa_items":7,"upstream_ready":true,...}

curl -X POST https://你的地址/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"qa","messages":[{"role":"user","content":"你是谁"}]}'
```

`upstream_ready:false` 说明 `UPSTREAM_KEY` 没设，未命中的问题只会回一句提示。

## 五、免费额度够不够

| 项目 | 免费额度 | 你的实际消耗 |
|---|---|---|
| Worker 请求 | 10 万次/天 | 一轮语音对话约 1–3 次 → 几万轮 |
| CPU 时间 | 10ms/请求 | 纯字符串匹配，几百条表也在 1ms 内 |
| KV 读 | 10 万次/天 | 每 30 秒最多读一次（代码内有缓存） |
| KV 写 | 1000 次/天 | 只有你改问答表时才写 |
| 出站流量 | 免费 | — |

结论：个人 + 家人用，完全在免费额度内。

## 六、建议绑自己的域名

`*.workers.dev` 在国内访问不稳定。如果服务端在国内（不推荐）或想稳一点，用你自己的域名：

1. 确认域名托管在**同一个** Cloudflare 账号（NS 是 `xxx.ns.cloudflare.com` 就对了）；
2. `wrangler.toml` 里取消注释：
   ```toml
   routes = [
     { pattern = "qa.example.com", custom_domain = true }
   ]
   ```
3. `npx wrangler deploy`，证书和 DNS 记录会自动建好；
4. 服务端那边 `url` 改成 `https://qa.example.com/v1`。

服务端如果部署在香港/境外，直连 `workers.dev` 通常没问题，可以先不绑。

## 七、本地开发

```bash
npm install
npx wrangler dev        # http://127.0.0.1:8787，KV 自动本地模拟
node test-local.mjs     # 22 项断言，不需要启动服务
```

`.dev.vars` 放本地测试用的 `ADMIN_TOKEN`，不会上传。

## 八、改了哪些行为

和 `qa_router.py` 基本一致，但有两处差异：

| | Python 版 | Workers 版 |
|---|---|---|
| 相似度算法 | difflib SequenceMatcher | 中文 bigram Dice 系数（O(n)，省 CPU） |
| 改表生效 | 保存文件即热加载 | 网页保存后 ≤60 秒全局生效 |

其余一致：完全匹配 → 互相包含 → 相似度；`{time}` `{date}` 占位；命中不调模型；未命中转发；上游失败回中文兜底。

## 九、常见问题

| 现象 | 原因 |
|---|---|
| 部署报 KV namespace not found | `wrangler.toml` 里的 id 还是占位值 |
| `/admin/qa` 返回 401 | 没设 `ADMIN_TOKEN`，或令牌填错 |
| 命中不了 | 打开 `/health` 看 `qa_items` 是不是 0；或调低 `FUZZY`（如 0.45） |
| 设备没反应但 `/health` 正常 | 服务端 `url` 少了 `/v1`，或容器里没重启 |
| 上游 401/402 | `UPSTREAM_KEY` 错或余额/额度用尽，日志里会有 `[上游 xxx]` |
| 回答变慢 | `CHUNK` 调小会让分帧更碎，反而增加请求数；保持 10–15 |
