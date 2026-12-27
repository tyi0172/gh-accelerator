# GitHub 加速下载 (GitHub Accelerator)

基于 **Cloudflare Workers** 的 GitHub 资源加速下载工具。

通过边缘节点代理 Release 附件、Raw 文件和仓库源码，显著提升国内下载速度；内置访问密钥保护，未验证的访客连首页都看不到。

---

## 目录

- [功能特性](#功能特性)
- [目录结构](#目录结构)
- [快速开始（Cloudflare Workers）](#快速开始cloudflare-workers)
- [获取 API 密钥](#获取-api-密钥)
- [访问密钥](#访问密钥)
- [环境变量](#环境变量)
- [接口说明](#接口说明)
- [下载器接入](#下载器接入)
- [安全设计](#安全设计)
- [实现细节与优化点](#实现细节与优化点)
- [自测清单](#自测清单)
- [常见问题](#常见问题)
- [免责声明](#免责声明)
- [许可证](#许可证)

---

## 功能特性

| 能力 | 说明 |
|------|------|
| **Release 下载** | `releases/latest`、`releases/tag/vX`、`releases/download/...` 直链（直链不消耗 API 配额），列出全部附件与大小 |
| **Raw 文件** | `blob/分支/路径`、`raw/分支/路径`、`raw.githubusercontent.com/...` 三种链接都能解析 |
| **仓库 ZIP** | 输入 `owner/repo`（也支持完整仓库链接、`/tree/分支`），自动识别默认分支并打包 |
| **流式转发** | `/proxy` 边下边传，大文件不占内存、不落盘 |
| **断点续传** | 透传 `Range` / `If-Range`，支持 `206 Partial Content` |
| **域名白名单** | 仅放行 GitHub 相关域名，防止被当成任意代理 |
| **访问密钥** | HMAC 签名 Cookie，一次性验证，全路径拦截 |
| **无损下载** | 强制 `identity` 编码，剥离压缩冲突头，文件与原始一致 |
| **中文文件名** | 上游 `Content-Disposition` + RFC 5987 编码，下载不乱码 |
| **界面体验** | 深浅双主题、文件类型图标、附件筛选、一键复制全部链接、移动端适配 |

---

## 目录结构

```
.
├── worker.js      # Worker 主程序（单文件，直接粘贴）
├── README.md
└── LICENSE
```

所有代码均为单文件、零依赖，**不使用** KV / R2 / D1 / 任何存储。

---

## 快速开始（Cloudflare Workers）

### 1. 创建 Worker

登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers 和 Pages** → **创建应用程序** → **创建 Worker**，命名如 `github-accelerator`。

### 2. 粘贴代码

删除编辑器里的示例代码，把 [`worker.js`](./worker.js) 全文粘贴进去。

### 3. 配置变量（部署前）

进入 Worker → **设置** → **变量和密钥**。

> 这两个值怎么来？见 [获取 API 密钥](#获取-api-密钥)。


| 变量名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| `ACCESS_KEY` | 密钥 | 强烈建议 | 访问密码，为空则不校验 |
| `GITHUB_TOKEN` | 密钥 | 推荐 | API 配额 60 → 5000 次/小时 |
| `SESSION_TTL` | 文本 | 否 | 免验证秒数，默认 `604800`（7 天） |

> 变量改完要点 **保存并部署** 才生效。

### 4. 部署并访问

点右上角 **部署**。国内访问 `*.workers.dev` 会被屏蔽，请到 **触发器 → 添加自定义域** 绑定自己的域名。

### 5. 验证

打开你的域名，配了 `ACCESS_KEY` 会先看到「需要访问密钥」页面；输入密码进入下载首页，试一下：

- Release：`https://github.com/microsoft/vscode/releases/latest`
- Raw：`https://github.com/microsoft/vscode/blob/main/package.json`
- 仓库：`microsoft/vscode`

---

## 获取 API 密钥

这里有两个「密钥」，来源完全不同：**GitHub Token 要去 GitHub 申请**，**访问密钥是你自己定的密码**。

> 另外还有一个可选的 **Cloudflare API Token**，仅在用 Wrangler / CI 自动部署时才需要，见本节末尾。

### 一、GITHUB_TOKEN（向 GitHub 申请）

作用：把 GitHub API 配额从 **60 次/小时** 提到 **5000 次/小时**。不配也能用，但容易限流。

#### 方式 A：Classic Token（最简单）

1. 登录 GitHub → 右上角头像 → **Settings**
2. 左侧菜单最下方 → **Developer settings**
3. **Personal access tokens** → **Tokens (classic)**
4. 右上角 **Generate new token** → **Generate new token (classic)**
5. 按下面填写：

   | 字段 | 填什么 |
   |------|--------|
   | **Note** | `github-accelerator`（随便起，方便日后识别） |
   | **Expiration** | `No expiration`（或 90 天，到期需更换） |
   | **Scopes** | 只勾 `public_repo`（读取公开仓库） |

6. 拉到页面底部 → **Generate token**
7. 复制 `ghp_xxxxxxxxxxxx` —— **只显示这一次**，关掉页面就再也看不到

#### 方式 B：Fine-grained Token（更安全，可限定只读）

1. 同样进入 **Settings → Developer settings**
2. **Personal access tokens** → **Fine-grained tokens** → **Generate new token**
3. **Repository access**：选 `Public repositories (read-only)`
4. **Permissions → Repository permissions**：把 `Contents` 设为 `Read-only`（`Metadata` 会自动带只读）
5. 生成并复制 `github_pat_xxxxxxxxxxxx`

> 本工具只读取 GitHub 公开资源，方式 B 的只读权限已经够用，泄露风险也更小。

#### 验证 Token 是否有效

```bash
curl -s -H "Authorization: token 你的token" https://api.github.com/rate_limit \
  | grep -o '"limit":[0-9]*' | head -1
```

- 返回 `"limit":5000` → Token 生效
- 返回 401 / `Bad credentials` → 复制不完整或权限不对

#### 安全提醒

- Token 等同账号权限，**不要**写进代码里的 `USER_TOKEN` 再提交仓库
- 只放在平台的环境变量里（类型选「密钥 / Secret」）
- 一旦怀疑泄露：GitHub → Settings → Tokens 里立刻 **Revoke**

### 二、ACCESS_KEY（自己定，不需要申请）

访问密钥就是你自己想的一个密码，站点靠它判断「这个访客能不能看首页」，没有任何地方需要申请。

生成一个足够随机的字符串：

```bash
# Linux / macOS
openssl rand -base64 24

# 有 Node 的环境
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

要求与建议：

| 项 | 建议 |
|----|------|
| 长度 | ≥ 16 位 |
| 组成 | 字母 + 数字 + 符号混合，不要用生日、手机号、`123456` |
| 保存 | 记进密码管理器 |
| 更换 | 丢了不用找回，直接在控制台改成新的即可 |
| 影响 | 修改后所有已登录浏览器立刻失效，需要重新验证 |
| 禁止 | 不要写进代码里的 `USER_ACCESS_KEY` 并提交仓库 |

---

### 三、Cloudflare API Token（可选，仅 CLI / CI 用）

在控制台点几下就能部署，**不需要**这个；只有用 Wrangler 或 GitHub Actions 自动部署时才要。

1. 登录 Dashboard → 右上角头像 → **My Profile** → **API Tokens**
2. **Create Token** → 选模板 **Edit Cloudflare Workers**
3. 核对权限：`Account → Workers Scripts: Edit`、`Zone → Workers Routes: Edit`
4. 选择生效范围（Specific account / zone），可再收紧到单个 Worker
5. **Create Token** → 复制（**只显示一次**）
6. 本地使用：

```bash
export CLOUDFLARE_API_TOKEN=你的token
wrangler deploy
```

> 权限按最小化勾选；不要提交到仓库；泄露立刻在 API Tokens 页面 **Roll / Delete**。

---

## 访问密钥

开启后，**任何路径**（首页、`/api/*`、`/proxy` 下载）都必须先验证，校验在请求入口完成，绕不过去。

```
访问 → 验证页 → 输入密钥 → 写入签名 Cookie → 跳回原地址
之后 7 天内访问任意路径都不再弹验证
```

| 行为 | 说明 |
|------|------|
| 一次性验证 | 签名 Cookie `gh_acc_auth`，`HttpOnly` + `SameSite=Lax`，HTTPS 下自动 `Secure` |
| 防伪造 | HMAC-SHA256 签名，密钥即签名材料；改 `ACCESS_KEY` 后所有旧会话立即失效 |
| 防爆破 | 失败加 400–800ms 随机延迟，密码比较使用定长时间算法 |
| 防绕过 | 未验证的 POST 同样拦截；验证页 `no-store` 且禁止 iframe 嵌套 |
| 退出 | 首页底部「退出」，或访问 `/__logout` |
| 关闭保护 | 删除 `ACCESS_KEY` 与 `ACCESS_PASSWORD` 后重新部署 |

### 非浏览器客户端

```bash
# 请求头（推荐，密钥不进 URL / 日志）
curl -H "X-Access-Key: 你的密钥" "https://你的域名/api/repo?name=microsoft/vscode"

# 标准 Bearer
curl -H "Authorization: Bearer 你的密钥" "https://你的域名/api/repo?name=microsoft/vscode"

# 查询参数（给只能填链接的下载器用，注意会进日志）
https://你的域名/proxy?url=https%3A%2F%2F...&key=你的密钥
```

浏览器用 `?key=` 打开页面也可以：验证通过后自动种 Cookie 并跳到去掉 `key` 的干净地址。

---

## 环境变量

| 变量名 | 默认 | 说明 |
|--------|------|------|
| `GITHUB_TOKEN` | 空 | GitHub PAT（`public_repo` 即可），提升 API 配额 |
| `ACCESS_KEY` | 空 | 访问密码，**主开关** |
| `ACCESS_PASSWORD` | 空 | 别名，两者都配时优先 `ACCESS_KEY` |
| `SESSION_TTL` | `604800` | 免验证时长（秒），范围 300–2592000 |

> 代码里的 `USER_TOKEN` / `USER_ACCESS_KEY` 仅供本地调试，**开源部署请保持为空**。

---

## 接口说明

| 路径 | 方法 | 参数 | 返回 |
|------|------|------|------|
| `/` | GET / HEAD | — | 下载页面 |
| `/api/release` | GET | `url` Release 链接或 `owner/repo` | `{ success, repo, tag, html_url, assets[] }` |
| `/api/raw` | GET | `url` 文件链接 | `{ success, repo, ref, path, filename, url }` |
| `/api/repo` | GET | `name` = `owner/repo` | `{ success, repo, branch, size, stars, url }` |
| `/proxy` | GET / HEAD | `url` 目标地址 | 文件流（支持 `Range`，返回 `206`） |
| `/__auth` | GET / POST | 表单 `pw` | 验证页 / 302 带 Cookie |
| `/__logout` | GET | — | 302 清 Cookie |
| `/robots.txt` | GET | — | 禁止抓取 |

错误统一返回 `{ success: false, error }`，状态码可能是 `400 / 401 / 403 / 404 / 405 / 429 / 502`；
其中 `429` 表示 GitHub API 配额耗尽（附恢复时间提示），`405` 表示请求方法不支持。

示例：

```bash
curl -s "https://你的域名/api/repo?name=microsoft/vscode" -H "X-Access-Key: 密钥"
```

```json
{"success":true,"repo":"microsoft/vscode","branch":"main","stars":165000,"size":524288000,"url":"/proxy?url=https%3A%2F%2F..."}
```

`/proxy` 仅允许以下域名及其子域：

```
github.com
raw.githubusercontent.com
objects.githubusercontent.com
github-releases.githubusercontent.com
codeload.github.com
github-production-release-asset-2e65be.s3.amazonaws.com
```

---

## 下载器接入

下载器（IDM / aria2 / 迅雷）不共享浏览器 Cookie，二选一：

```bash
# 给链接追加 key 参数
https://你的域名/proxy?url=...&key=你的密钥

# 或设置请求头
X-Access-Key: 你的密钥
```

---

## 安全设计

| 面 | 措施 |
|----|------|
| 访问控制 | 全路径入口校验，签名 Cookie，不支持跳过 |
| 密码比较 | 定长时间比较，避免逐字符时序泄露 |
| 开放重定向 | `next` 参数只接受站内相对路径，`//`、反斜杠、绝对地址全部打回 |
| XSS | 接口返回的文本一律通过 DOM + `textContent` 写入，不拼 `innerHTML`、不写内联事件 |
| 代理滥用 | 域名白名单，非 GitHub 域名直接 403 |
| 下载完整性 | 强制 `identity` 编码，剥离 `Content-Encoding` 与失配的 `Content-Length` |
| 请求方法 | `/api/*` 仅 GET，`/proxy` 仅 GET / HEAD，其余返回 `405` |
| 机器可读 401 | `/api/*` 返回 JSON、`/proxy` 返回纯文本，不会把 HTML 验证页丢给下载器 |
| 点击劫持 | 首页与验证页 `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'` |
| 缓存泄漏 | 首页与验证页 `Cache-Control: no-store` |
| 响应头加固 | CSP（nonce 限制内联样式/脚本）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` |
| 入参校验 | `owner` / `repo` / `ref` 白名单字符，避免拼接注入 API 路径 |

---

## 实现细节与优化点

本轮修订的重点（代码内以 `[修复 N]` 标注）：

1. **标签精准解析**：旧代码用 `tail.indexOf('/tag/')` 判断，而 `tail` 实际是 `tag/v1.0.0`，永远匹配不到，导致所有 tag 链接都回落成 latest。现在按标签请求 `releases/tags/{tag}`；`releases/download/...` 直链直接转发，不消耗 API 配额。
2. **下载完整性**：请求带 `Accept-Encoding: identity`；响应剥离 `Content-Encoding`，存在压缩头时同时丢掉失配的 `Content-Length`，避免边缘解压后文件损坏。
3. **HEAD 透传**：按原始方法请求上游，下载器探测不再偷偷拉整个文件。
4. **文件名**：优先取上游 `Content-Disposition`（含 `filename*`），否则回退 URL 末段；非 ASCII 走 RFC 5987，并清理引号、反斜杠与控制字符。
5. **XSS**：结果区改为 DOM 构建，文件名、仓库名、错误信息全部 `textContent`；复制按钮用事件绑定，不再拼 `onclick` 字符串。
6. **接口 401**：`/api/*` 与 `/proxy` 未验证时返回 JSON / 纯文本，前端据此提示「验证已过期」，下载器也不会收到一张 HTML。
7. **入参校验**：`owner` / `repo` / `ref` 只接受合法字符；支持 `owner/repo`、完整链接、`.git` 后缀、`/tree/分支/子目录`。
8. **方法限制**：API 仅 GET、代理仅 GET / HEAD，其余返回 `405`。
9. **错误提示**：区分 404、Token 失效、配额耗尽（附恢复分钟数），不再直接吐 GitHub 原文。
10. **界面重做**：响应式布局、深浅双主题、文件类型图标、附件筛选、复制全部链接、载入 / 空 / 错误状态；首页与验证页同时加上 CSP 等安全响应头。
11. **元数据缓存**：未配置 `GITHUB_TOKEN` 时，公开 Release / 仓库信息在实例内缓存 60 秒，缓解 60 次/小时的配额限制。
12. **登录解析**：手写 `application/x-www-form-urlencoded` 解析，不依赖 `request.formData()`；`escapeHtml` 补单引号。

---

## 自测清单

```bash
# 1. 未验证 → 401
curl -s -o /dev/null -w "%{http_code}\n" https://你的域名/api/repo

# 2. 错误密钥 → 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST -d "pw=wrong" https://你的域名/__auth

# 3. 正确密钥 → 302 + Set-Cookie
curl -s -D - -o /dev/null -X POST -d "pw=密钥" https://你的域名/__auth | grep -i "set-cookie\|location"

# 4. 带 Cookie 访问 → 200
curl -s -o /dev/null -w "%{http_code}\n" -H "Cookie: gh_acc_auth=..." https://你的域名/

# 5. 断点续传 → 206
curl -s -D - -o /dev/null -H "Cookie: gh_acc_auth=..." -H "Range: bytes=0-99" \
  "https://你的域名/proxy?url=<encodeURIComponent 后的地址>" | grep -i "206\|content-range"

# 6. 标签解析 → 返回对应 tag（而不是 latest）
curl -s -H "X-Access-Key: 密钥" \
  "https://你的域名/api/release?url=https%3A%2F%2Fgithub.com%2Fowner%2Frepo%2Freleases%2Ftag%2Fv1.0.0" | grep -o '"tag":"[^"]*"'

# 7. HEAD 探测 → 200 且无 body
curl -s -I -H "X-Access-Key: 密钥" "https://你的域名/proxy?url=<encodeURIComponent 后的地址>" | head -6

# 8. 错误方法 → 405
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://你的域名/api/repo
```

浏览器侧：验证一次后刷新、切路径、点下载都不再弹验证页；点「退出」回到验证页；
右上角可切换深浅主题（存在 `localStorage`），附件超过 8 个时结果区会出现筛选框。

---

## 常见问题

### 部署与配置

<details>
<summary><b>部署后打开是空白页 / 500？</b></summary>
检查 <code>worker.js</code> 是否完整粘贴（尤其 HTML 部分被截断），变量名是否写错。Dashboard 在线编辑器保存后必须点 <b>部署</b>。
</details>

<details>
<summary><b>workers.dev 域名打不开？</b></summary>
国内屏蔽，必须绑定自定义域名：Worker → <b>触发器</b> → <b>添加自定义域</b>。
</details>

<details>
<summary><b>改了代码或变量不生效？</b></summary>
Cloudflare 要「保存并部署」，只保存仍是旧版本；环境变量同理。
</details>

<details>
<summary><b>用 Wrangler 怎么部署？</b></summary>
<code>wrangler.toml</code> 里写 <code>main = "worker.js"</code>；敏感变量用 <code>wrangler secret put GITHUB_TOKEN</code>，不要写进 toml 再提交仓库。
</details>

<details>
<summary><b>自定义域名一直提示证书错误？</b></summary>
DNS 未生效或证书未签发完成，等几分钟；域名必须已托管在 Cloudflare（NS 已切换）。
</details>

### 密钥与登录

<details>
<summary><b>GitHub Token 在哪里申请？</b></summary>
见上文 <a href="#获取-api-密钥">获取 API 密钥</a>，有 Classic 与 Fine-grained 两种方式，附权限勾选和验证命令。
</details>

<details>
<summary><b>配了 Token 还是 60 次/小时？</b></summary>
用 <code>curl -H "Authorization: token 你的token" https://api.github.com/rate_limit</code> 看 <code>"limit"</code>：5000 才生效，401 说明 Token 错误或没权限。
</details>

<details>
<summary><b>不配 ACCESS_KEY 会怎样？</b></summary>
不校验，任何人拿到域名都能用。公开部署务必配置。
</details>

<details>
<summary><b>密码输对却一直回到验证页？</b></summary>
① 响应是否带 <code>Set-Cookie</code>（CDN 或响应头改写规则可能删掉）；② 是否 HTTPS 访问（<code>Secure</code> Cookie 只在 https 下发）；③ 是否换了域名（Cookie 按域名隔离）；④ 刚改过 <code>ACCESS_KEY</code> 会让旧会话失效。
</details>

<details>
<summary><b>忘记密钥了怎么办？</b></summary>
不用找回：控制台把 <code>ACCESS_KEY</code> 改成新值并重新部署即可。
</details>

<details>
<summary><b>想临时分享给朋友？</b></summary>
把密钥告诉他，或发 <code>https://你的域名/?key=密钥</code>（密钥会进浏览器历史和日志，用完记得换）。收回权限就是改 <code>ACCESS_KEY</code>。
</details>

<details>
<summary><b>密钥泄露了怎么办？</b></summary>
立刻修改 <code>ACCESS_KEY</code> 并部署，所有旧 Cookie 立即失效；同时确认 GitHub Token 是否也泄露，必要时 Revoke 重建。
</details>

<details>
<summary><b>下载器（IDM / aria2 / 迅雷）提示要密码？</b></summary>
下载器不共享浏览器 Cookie：给链接加 <code>&amp;key=密钥</code>，或在下载器里设置请求头 <code>X-Access-Key: 密钥</code>。
</details>

<details>
<summary><b>能用 <code>?key=</code> 直接调 API 吗？</b></summary>
可以，但密钥会出现在 URL 和访问日志里；生产环境优先用请求头 <code>X-Access-Key</code> 或 <code>Authorization: Bearer</code>。
</details>

### 下载与代理

<details>
<summary><b>下载的文件打不开 / 损坏？</b></summary>
多为压缩头冲突。本代码已请求 <code>identity</code> 并剥离 <code>Content-Encoding</code>；若站点另开了智能压缩 / Brotli，请对 <code>/proxy</code> 排除。
</details>

<details>
<summary><b>中文文件名乱码？</b></summary>
已按 RFC 5987 输出 <code>filename*=UTF-8''...</code>；仍乱码请检查是否有网关改写了 <code>Content-Disposition</code>。
</details>

<details>
<summary><b>断点续传不生效？</b></summary>
需要客户端发 <code>Range</code> 且上游返回 <code>206</code>。自测：<code>curl -H "Range: bytes=0-99" ...</code> 看是否 <code>206</code> + <code>Content-Range</code>。
</details>

<details>
<summary><b>填了 tag 却总拿到最新版本？</b></summary>
旧版代码判断标签的条件写错了（<code>tail.indexOf('/tag/')</code> 永远返回 -1），所有 tag 链接都会回落成 latest。更新到当前 <code>worker.js</code> 后按 <code>/releases/tags/{tag}</code> 精确获取；<code>releases/download/...</code> 直链则直接转发，连 API 都不查。
</details>

<details>
<summary><b>提示「配额已用尽」怎么办？</b></summary>
GitHub API 未认证时每小时只有 60 次，用尽后需等窗口重置（提示里会给出恢复分钟数），或配置 <code>GITHUB_TOKEN</code> 提升到 5000 次/小时。未配置 Token 时，同一仓库的 Release / 仓库信息会缓存 60 秒，重复点击不会重复消耗配额。
</details>

<details>
<summary><b>大文件会超时或爆内存吗？</b></summary>
不会。<code>/proxy</code> 是流式转发，函数不把整个文件读进内存，也不落盘。
</details>

<details>
<summary><b>报 403 Forbidden: source not allowed？</b></summary>
目标域名不在白名单。只放行 GitHub 相关域名；确需新增，改代码里的 <code>allowedHosts</code>。
</details>

<details>
<summary><b>报 502 Proxy error？</b></summary>
上游不可达或被限流。稍后重试；Release 大文件偶发失败可重试，或配置 GitHub Token 提升配额。
</details>

<details>
<summary><b>分享的下载链接别人打不开？</b></summary>
开启密钥后对方同样要验证，这是保护机制。临时给用可附 <code>&amp;key=</code>。
</details>

<details>
<summary><b>能下载私有仓库吗？</b></summary>
不能，仅支持公开仓库；私有请用 GitHub CLI 或登录后下载。
</details>

<details>
<summary><b>ZIP 下载的是整个仓库吗？</b></summary>
是默认分支的完整源码包，自动识别 <code>main</code> / <code>master</code> 等默认分支。
</details>

### 配额与安全

<details>
<summary><b>免费额度够用吗？</b></summary>
Workers 免费版每天 10 万次请求，个人使用足够；可在 Dashboard 查看用量与限流情况。
</details>

<details>
<summary><b>会被别人拿去做免费加速器吗？</b></summary>
配了 <code>ACCESS_KEY</code> 就不会：未验证请求只会拿到验证页。可再叠加速率限制 / WAF。
</details>

<details>
<summary><b>接口返回的文本安全吗？</b></summary>
前端渲染一律走 <code>textContent</code>，不拼 <code>innerHTML</code>；恶意仓库名 / 文件名只会显示成普通文本。
</details>

## 免责声明

**最后更新：2026 年 11 月**

请在使用本项目（以下简称「本工具」）前完整阅读本声明。下载、部署、访问或以任何方式使用本工具，即视为你已阅读、理解并同意以下全部条款；如不同意，请立即停止使用并删除已部署的实例。

### 一、性质与用途

1. 本工具是一个**开源技术示例**，仅用于学习研究、技术交流与个人自用，不构成任何商业服务或产品。
2. 本工具与 GitHub、Cloudflare、腾讯云及其关联公司**没有任何隶属、合作、赞助或背书关系**，相关名称与商标归其各自权利人所有。
3. 本工具不提供、不托管、不缓存、不修改任何文件内容，仅对用户指定的 GitHub 公开资源做请求转发；文件的版权与许可归原作者或原项目所有。

### 二、禁止用途

使用者承诺**不**将本工具用于下列用途，否则后果自负：

1. 下载、传播侵权、盗版、违法或违反公序良俗的内容；
2. 规避付费、授权、地域限制或任何访问控制机制；
3. 对 GitHub、Cloudflare、腾讯云或任何第三方发起攻击、扫描、压测、爬取或滥用；
4. 违反 GitHub 服务条款、平台方政策或使用者所在地法律法规的行为；
5. 将本工具包装为商业服务对外售卖、代充或作为收费产品的核心能力；
6. 任何可能损害他人合法权益或公共利益的行为。

### 三、第三方服务

1. 本工具依赖 GitHub REST API 与第三方 CDN / 边缘计算平台运行，其可用性、限流策略、计费规则由对应服务商决定并可随时变更。
2. 使用本工具即表示你同时受 GitHub 服务条款、Cloudflare 服务条款或腾讯云服务协议约束；因违反上述条款导致的封禁、限流、扣费或法律责任，由使用者自行承担。
3. 本工具不保证任何第三方接口的长期可用性；接口变更、下线或鉴权调整可能导致功能失效。

### 四、数据、日志与隐私

1. 本工具**不主动收集、不上传、不存储**使用者的个人信息；访问密钥仅以 HMAC 签名 Cookie 的形式存在于浏览器，服务端不落库、不写日志。
2. 请求仍会经过 CDN / 边缘平台，平台方可能按其隐私政策记录访问日志（IP、UA、URL 等）；此类日志不由本工具控制。
3. 通过 `?key=` 方式传递密钥时，密钥可能出现在 URL、浏览器历史与访问日志中，请自行评估风险并优先使用请求头方式。
4. 本工具不设置任何统计、追踪或广告代码。

### 五、密钥与账号安全

1. GitHub Token、访问密钥（ACCESS_KEY）由使用者自行申请、设置与保管，本工具不提供找回、托管或代管服务。
2. 因密钥泄露、弱口令、配置错误、将密钥硬编码进公开仓库等造成的未授权访问、配额消耗或数据损失，由使用者自行承担。
3. 建议定期轮换密钥，并在怀疑泄露时立即撤销 GitHub Token、修改 ACCESS_KEY 并重新部署。

### 六、服务可用性与责任限制

1. 本工具按**「现状」（AS IS）**提供，不附带任何明示或默示的担保，包括但不限于适销性、特定用途适用性与不侵权担保。
2. 作者不对下列情形承担任何责任：服务中断、下载失败、文件损坏、速度不达预期、配额耗尽、平台封禁、数据丢失或任何间接、附带、特殊、惩罚性损害。
3. 在任何情况下，作者对使用者承担的全部责任总额不超过使用者为本工具实际支付的费用（本工具免费，故为零）。
4. 使用者应自行评估部署与使用的风险，包括但不限于平台费用、合规成本与业务影响。

### 七、合规提示

1. 在中国大陆境内以公开域名提供网站服务，通常需要完成 ICP 备案并遵守《网络安全法》《数据安全法》《个人信息保护法》等相关规定；备案与合规义务由部署者自行承担。
2. 使用者不得利用本工具从事危害网络安全、规避网络监管或其他违法违规活动。
3. 本工具不提供任何规避地域限制或审查的能力，也不应被用于此类目的。

### 八、投诉与处理

1. 若权利人认为经本工具转发的某些内容侵犯其合法权益，可通过仓库 Issue 或邮件联系维护者，并提供权属证明与具体链接。
2. 维护者将在核实后**合理时间内**处理，包括但不限于移除相关示例、限制默认白名单或更新文档说明。
3. 本工具本身不存储内容，删除仓库或停止部署即可终止转发行为。

### 九、声明变更

1. 维护者保留随时修改本声明的权利，修改后随代码一同发布，不再单独通知。
2. 变更发布后继续使用本工具，视为接受修改后的条款。
3. 本声明与仓库中的 `LICENSE`（MIT）共同适用；如两者存在冲突，以更严格者为准。

### 十、其他

1. 本声明不构成法律意见；如需合规评估，请咨询具备资质的专业律师。
2. 若本声明中的任何条款被认定为无效或不可执行，不影响其余条款的效力。
3. 本声明的解释与适用，以使用者所在地法律及所依赖平台的服务条款为准。

---

> ⚠️ **再次提醒**：本工具仅用于学习研究用途。请遵守 GitHub 服务条款及相关法律法规，不得用于下载侵权或违法内容。使用即表示你已理解并接受上述全部条款与风险。

## 许可证

[MIT](LICENSE)

---

**Powered by Cloudflare Workers**
