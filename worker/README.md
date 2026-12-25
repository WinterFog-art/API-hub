# API Hub 后端代理（Cloudflare Workers）

把上游服务商的真实 API Key 放在服务端，前端只持有你自己设定的访问令牌，
这样把 API Hub 网页分享给别人时，不会泄露你的真实 Key。

## 部署步骤

1. 注册 / 登录 [Cloudflare](https://dash.cloudflare.com/)（免费套餐即可）。
2. 在本目录执行：

   ```bash
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put UPSTREAM_API_KEY   # 粘贴上游服务商的真实 Key
   npx wrangler secret put ACCESS_TOKEN       # 自己生成一串随机字符作为访问令牌
   ```

   也可以在 Cloudflare 控制台的 Worker 设置里手动添加这两个 Secret。
3. 部署完成后会得到一个地址，例如 `https://api-hub-proxy.<你的子域>.workers.dev`。

## 前端配置

在 API Hub 页面里：

- 服务商预设选「自定义」
- API Base URL 填 `https://api-hub-proxy.<你的子域>.workers.dev/v1`
- API Key 填上面设置的 `ACCESS_TOKEN`（不是上游真实 Key）
- 模型填上游支持的模型名，点「加载模型列表」也可直接拉取

## 配置项

见 `wrangler.toml` 与 `index.js` 头部注释：上游地址、允许的跨域来源、
模型白名单、单次输出上限、每 IP 限流。

## 安全说明

- 代理只开放 `/v1/models` 与 `/v1/chat/completions` 两个端点。
- 所有请求必须携带正确的 `ACCESS_TOKEN`；令牌泄露时在控制台更换即可，
  不影响上游真实 Key。
- 内存限流为近似值；公开分享前建议在 Cloudflare 控制台再开启
  Rate Limiting 规则，并设置模型白名单与输出上限控制费用。
