# GitHub 加速下载 (GitHub Accelerator)

🚀 基于 **Cloudflare Workers** 的 GitHub 资源加速下载工具。

通过 Cloudflare 全球 CDN 网络代理下载 GitHub Release、Raw 文件和仓库源码，显著提升国内用户的下载速度。

---

## 📋 目录

- [功能特性](#-功能特性)
- [技术架构](#-技术架构)
- [准备工作](#-准备工作)
- [部署教程](#-部署教程)
  - [方式一：Dashboard 一键部署](#方式一dashboard-一键部署推荐新手)
  - [方式二：Wrangler CLI 部署](#方式二wrangler-cli-部署推荐开发者)
- [配置 GitHub Token（推荐）](#-配置-github-token推荐)
- [配置访问密钥（强烈建议）](#-配置访问密钥强烈建议)
- [绑定自定义域名（必须）](#-绑定自定义域名必须)
- [验证部署](#-验证部署)
- [使用指南](#-使用指南)
- [常见问题](#-常见问题)
- [许可证](#-许可证)

---

## ✨ 功能特性

- **Release 下载** — 获取 GitHub 项目发布版中的附件（.zip、.tar.gz、.exe 等）
- **Raw 文件获取** — 下载仓库中的单个文件（图片、脚本、配置文件等）
- **仓库 ZIP 打包** — 一键下载整个仓库的源码压缩包，自动识别默认分支
- **断点续传** — 支持 Range 请求头透传，大文件下载更稳定
- **密钥访问保护** — 可选用环境变量设置访问密码，未验证时**任何路径**都无法访问
- **一次性验证** — 验证通过后写入签名 Cookie，默认 7 天内不再重复输入
- **美观界面** — 现代化的 Web UI，操作直观
- **跨域支持** — 内置 CORS 头，方便集成到其他应用

## 🛠 技术架构

```
Cloudflare Workers (Serverless) + GitHub REST API v3
```

访问校验由 Worker 入口统一完成（HMAC-SHA256 签名 Cookie，无额外存储依赖）。

---

## 🏁 准备工作

开始部署前，请确保你有：

| 项目 | 说明 |
|------|------|
| ✅ **Cloudflare 账号** | [注册](https://dash.cloudflare.com/sign-up)，免费 |
| ✅ **一个域名** | 托管在 Cloudflare 的域名（用于国内访问，下文详述） |
| ✅ **GitHub 账号（可选）** | 用于 Fork/Star 本项目，非必须 |

> ⚠️ `workers.dev` 域名在国内无法访问，部署后必须绑定**自定义域名**才能在国内正常使用。下文有详细步骤。

---

## 🚀 部署教程

### 方式一：Dashboard 一键部署（推荐新手）

**第 1 步：创建 Worker**

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. 左侧菜单 → **Workers 和 Pages**
3. 点击 **创建应用程序** → **创建 Worker**
4. 给 Worker 命名（例如 `github-accelerator`）

**第 2 步：粘贴代码**

1. 删除编辑器中默认生成的代码
2. 打开本项目的 [`worker.js`](./worker.js)，全选复制全部代码
3. 粘贴到 Cloudflare 编辑器中

**第 3 步：配置变量（部署前）**

进入 Worker → **设置** → **变量和密钥**，建议一次配好：

| 变量名 | 是否必须 | 说明 |
|--------|----------|------|
| `GITHUB_TOKEN` | 推荐 | 提升 API 配额，见 [配置 GitHub Token](#-配置-github-token推荐) |
| `ACCESS_KEY` | 强烈建议 | 访问密码，见 [配置访问密钥](#-配置访问密钥强烈建议) |

> 变量配完记得点 **保存并部署**，否则不生效。

**第 4 步：部署**

1. 点击右上角的 **部署** 按钮
2. 部署成功后继续下一步绑定自定义域名（`workers.dev` 在国内无法访问）

### 方式二：Wrangler CLI 部署（推荐开发者）

```bash
# 1. 安装 wrangler
npm install -g wrangler

# 2. 登录 Cloudflare（浏览器会打开登录页面）
wrangler login

# 3. 进入项目目录
cd gh-accelerator

# 4. 部署（使用项目中的 wrangler.toml 配置）
wrangler deploy
```

敏感变量不要写进 `wrangler.toml`，用 secret 命令写入（只存在 Cloudflare 上，不会进仓库）：

```bash
wrangler secret put GITHUB_TOKEN
wrangler secret put ACCESS_KEY
```

---

## 🔑 配置 GitHub Token（推荐）

> **为什么要配？** 不配 Token 时 GitHub API 限流仅 **60 次/小时**，配了提升到 **5000 次/小时**。

### 获取 Token

1. 访问 https://github.com/settings/tokens
2. 点击 **Generate new token (classic)**
3. 名称填 `Cloudflare Worker`，过期时间选 **No expiration**
4. 勾选权限：`public_repo`（公开仓库读取权限）
5. 点击 **Generate token**
6. ⚠️ **立即复制**生成的 Token（关闭页面后不再显示）

### 配置到 Cloudflare

1. 进入 Worker → **设置** → **环境变量**
2. 点击 **添加变量**
3. 变量名称：`GITHUB_TOKEN`
4. 变量值：粘贴刚才复制的 Token
5. 点击 **保存并部署**

### ⚠️ 安全警告

**千万不要** 把 Token 直接填在 `worker.js` 的 `USER_TOKEN` 变量里再提交到 GitHub！

```javascript
var USER_TOKEN = 'ghp_xxxxxx'; // ❌ 错误！Token 会公开在 GitHub 上
```

正确做法永远是使用 **Cloudflare 环境变量**（见上方步骤），或者本地开发时使用 `wrangler.toml`（已加入 `.gitignore`）：

```toml
[vars]
GITHUB_TOKEN = "你的_token_在这里"
```

---

## 🔒 配置访问密钥（强烈建议）

> **为什么要配？** Worker 地址一旦公开，任何人都能拿它当免费下载加速器，消耗你的请求配额、GitHub Token 额度，甚至被滥用。开启密钥访问后，**没通过验证的人连首页都看不到**。

### 工作方式

开启后，访问你的域名会先出现一个「需要访问密钥」的验证页：

```
输入密钥 → 验证 → 写入签名 Cookie（HttpOnly）→ 跳回原地址
此后 7 天内访问首页、/api/*、/proxy 下载都不再弹出验证
```

- 校验在 Worker 入口统一进行，**任何路径都绕不过去**（首页、API、文件代理下载一视同仁）
- 未通过验证的请求（包括 POST）一律只会拿到验证页，不会触达业务逻辑
- Cookie 由密钥派生 HMAC-SHA256 签名，改一个字符即失效；**修改 `ACCESS_KEY` 会让所有旧会话立刻失效**
- 验证页本身：不缓存、禁止 iframe 嵌套、失败 400–800ms 随机延迟（降低暴力猜解）

### 配置步骤

1. 进入 Worker → **设置** → **变量和密钥** → **添加变量**
2. 变量名称：`ACCESS_KEY`
3. 变量值：你的访问密码（建议 12 位以上，字母+数字+符号）
4. 类型选择 **密钥**（加密存储，控制台不再明文显示）
5. 点击 **保存并部署**

### 可用变量

| 变量名 | 必填 | 默认值 | 说明 |
|--------|------|--------|------|
| `ACCESS_KEY` | 否 | （空） | 访问密码，**最主要的开关** |
| `ACCESS_PASSWORD` | 否 | （空） | 别名，两个都配时优先 `ACCESS_KEY` |
| `SESSION_TTL` | 否 | `604800` | 验证通过后的免验证时长（秒），范围 300 ～ 2592000（5 分钟～30 天） |

> 验证页地址固定为 `/__auth`（表单也提交到这里），退出地址为 `/__logout`。

> ⚠️ 两个密钥变量都为空时，访问校验**自动关闭**。这是为了避免配漏变量把自己锁在门外，但公开部署时请务必配置。

### 验证效果

打开无痕窗口访问你的域名：

| 状态 | 预期结果 |
|------|----------|
| 未验证 | 看到「需要访问密钥」页面，输错提示「密钥不正确」 |
| 输入正确 | 跳回原来的地址，正常显示下载首页 |
| 再刷新 / 换路径 | 直接进入，不再要求验证 |
| 点页面底部「退出」 | 回到验证页（清除 Cookie） |

### 非浏览器客户端（curl / 下载器）

浏览器靠 Cookie 自动记住验证状态，命令行工具不会，任选一种方式带上密钥：

```bash
# 方式 1：请求头（推荐，密钥不会出现在 URL / 日志里）
curl -H "X-Access-Key: 你的密钥" "https://你的域名/api/repo?name=microsoft/vscode"

# 方式 2：标准 Bearer
curl -H "Authorization: Bearer 你的密钥" "https://你的域名/api/repo?name=microsoft/vscode"

# 方式 3：查询参数（方便 IDM / aria2 等只能填链接的下载器，注意密钥会出现在 URL 中）
https://你的域名/proxy?url=https%3A%2F%2F...&key=你的密钥
```

浏览器里带 `?key=你的密钥` 打开页面也可以：验证通过后会自动写入 Cookie 并跳转到去掉 `key` 的干净地址。

### 常见操作

| 想做什么 | 怎么做 |
|----------|--------|
| 换密码 | 修改 `ACCESS_KEY` → 保存并部署，旧验证全部失效 |
| 临时关闭保护 | 删除 `ACCESS_KEY`（和 `ACCESS_PASSWORD`）→ 保存并部署 |
| 让验证更持久 | 把 `SESSION_TTL` 设为 `2592000`（30 天） |
| 让验证更严格 | 把 `SESSION_TTL` 设为 `300`（5 分钟后重新验证） |
| 忘记密码 | 直接在控制台改 `ACCESS_KEY` 即可，不需要旧密码 |

### ⚠️ 安全警告

同样**不要**把真实密钥写进代码里的 `USER_ACCESS_KEY`：

```javascript
var USER_ACCESS_KEY = 'my-password'; // ❌ 错误！会公开在 GitHub 上
```

该变量仅用于本地调试，开源部署请保持为空。

---

## 🌐 绑定自定义域名（必须）

> ⚠️ 由于 `workers.dev` 域名在国内被屏蔽，**必须绑定自定义域名**才能在国内正常使用。

### 前提条件

你需要一个已托管在 Cloudflare 的域名（如 `example.com`）。如果没有，可以去域名注册商购买一个（如阿里云、腾讯云、Namesilo 等），然后在 Cloudflare 添加站点。

### 绑定步骤

1. 在 Cloudflare Dashboard 进入你的 Worker
2. 点击 **触发器** → **添加自定义域**
3. 输入你的域名（如 `gh-acc.yourdomain.com`）
4. Cloudflare 会自动添加 DNS 记录并颁发 SSL 证书
5. 等待几分钟，证书生效后即可通过你的自定义域名访问

> 💡 **提示：** 如果域名还未托管到 Cloudflare，参考 [Cloudflare 官方文档](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) 添加站点。

---

## ✅ 验证部署

打开浏览器访问你绑定的自定义域名：

- **配了 `ACCESS_KEY`** → 先看到「需要访问密钥」页面，输入密码进入下载首页
- **没配 `ACCESS_KEY`** → 直接看到深色主题的下载首页

登录后尝试以下测试：

| 功能 | 测试输入 |
|------|----------|
| Release 下载 | `https://github.com/microsoft/vscode/releases/latest` |
| Raw 文件 | `https://github.com/microsoft/vscode/blob/main/package.json` |
| 仓库 ZIP | `microsoft/vscode` |

如果一切正常，恭喜你 🎉

> 国内用户访问时用的是你的自定义域名，速度会比直接访问 GitHub 快很多。

---

## 📖 使用指南

### Release 下载
输入 GitHub Release 链接，获取附件下载列表。

```
https://github.com/用户/仓库/releases/latest
https://github.com/用户/仓库/releases/tag/v1.0.0
```

### Raw 文件
输入仓库内文件的 blob 链接，获取加速下载地址。

```
https://github.com/用户/仓库/blob/分支/路径/文件.ext
```

### 仓库 ZIP
输入 `用户/仓库` 格式，一键下载整个仓库源码压缩包。

```
microsoft/vscode
```

### 分享下载链接
开启了访问密钥时，别人打开你复制的下载链接同样需要输入密钥（这正是保护的意义）。想临时给对方用，可以把链接和密钥一起发给他，或让对方用 `?key=` 方式打开。

---

## ❓ 常见问题

<details>
<summary><b>部署后页面空白怎么办？</b></summary>
检查 <code>worker.js</code> 是否完整复制，尤其是 HTML 部分是否被截断。
</details>

<details>
<summary><b>一直要求输入密钥，输对了还是回到验证页？</b></summary>
按顺序排查：<br>
1. 是否用 <b>无痕窗口</b> 测试（避免旧 Cookie 干扰）；<br>
2. 浏览器是否禁用了 Cookie（验证依赖一个 HttpOnly Cookie）；<br>
3. 是否在多个域名下访问（Cookie 按域名隔离，换域名需重新验证）；<br>
4. 修改过 <code>ACCESS_KEY</code> 后旧会话会立即失效，属正常现象，重新验证即可。
</details>

<details>
<summary><b>密钥输错很多次会被封 IP 吗？</b></summary>
不会封禁，但每次失败会加 400–800ms 随机延迟以降低猜解速度。建议密钥至少 12 位、字母数字符号混合。
</details>

<details>
<summary><b>忘记密钥了怎么办？</b></summary>
在 Cloudflare 控制台把 <code>ACCESS_KEY</code> 改成新值 → 保存并部署。不需要旧密钥，修改后所有人（包括你自己）都要用新密钥重新验证。
</details>

<details>
<summary><b>怎么退出验证状态 / 换个人用？</b></summary>
点下载首页底部的「退出」，或直接访问 <code>/__logout</code>，会清除验证 Cookie 并回到验证页。
</details>

<details>
<summary><b>下载器（IDM、aria2、迅雷）提示要密码怎么办？</b></summary>
下载器不共享浏览器的 Cookie。给链接加上 <code>&amp;key=你的密钥</code> 参数，或在下载器里设置请求头 <code>X-Access-Key: 你的密钥</code>。
</details>

<details>
<summary><b>开启密钥后，其他网站还能调用我的 API 吗？</b></summary>
不能靠 Cookie（跨域请求不会带上你的验证 Cookie），需要对方在请求头里显式带 <code>X-Access-Key</code>。这属于预期行为，不建议把密钥公开给第三方页面。
</details>

<details>
<summary><b>下载链接点击后报 502？</b></summary>
GitHub Release 的大文件可能被限流，稍后重试即可。也可以配置 GitHub Token 提升配额。
</details>

<details>
<summary><b>如何更新代码？</b></summary>
Dashboard 方式：直接复制新代码覆盖 → 部署；CLI 方式：修改后重新运行 <code>wrangler deploy</code>。环境变量不会因更新代码丢失。
</details>

<details>
<summary><b>workers.dev 域名打不开怎么办？</b></summary>
<code>workers.dev</code> 域名在国内被屏蔽，无法直接访问。请绑定一个托管在 Cloudflare 的自定义域名即可解决，具体步骤见上方<a href="#-绑定自定义域名必须">绑定自定义域名</a>一节。
</details>

<details>
<summary><b>能下载私有仓库吗？</b></summary>
不能。本工具只支持公开仓库。私有仓库建议直接使用 GitHub CLI 或登录后下载。
</details>

<details>
<summary><b>下载的文件和原始文件一致吗？</b></summary>
完全一致。这是无损代理下载，文件内容与 GitHub 直接下载完全一致。
</details>

## ⚠️ 声明

本工具仅用于学习研究用途，请遵守 GitHub 服务条款及相关法律法规。不得用于下载侵权或违法内容。

---

## 📄 许可证

[MIT](LICENSE)

---

**Powered by Cloudflare Workers**
