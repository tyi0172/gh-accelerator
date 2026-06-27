# GitHub 加速下载 (GitHub Accelerator)

🚀 基于 **Cloudflare Workers** 的 GitHub 资源加速下载工具。

通过 Cloudflare 全球 CDN 网络代理下载 GitHub Release、Raw 文件和仓库源码，显著提升国内用户的下载速度。

---

## 📋 目录

- [功能特性](#-功能特性)
- [技术架构](#-技术架构)
- [准备工作](#️-准备工作)
- [部署教程](#-部署教程)
  - [方式一：Dashboard 一键部署](#方式一dashboard-一键部署推荐新手)
  - [方式二：Wrangler CLI 部署](#方式二wrangler-cli-部署推荐开发者)
- [配置 GitHub Token（推荐）](#-配置-github-token推荐)
- [配置自定义域名（可选）](#-配置自定义域名可选)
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
- **美观界面** — 现代化的 Web UI，操作直观
- **跨域支持** — 内置 CORS 头，方便集成到其他应用

## 🛠 技术架构

```
Cloudflare Workers (Serverless) + GitHub REST API v3
```

---

## 🏁 准备工作

开始部署前，请确保你有：

| 项目 | 说明 |
|------|------|
| ✅ **Cloudflare 账号** | [注册](https://dash.cloudflare.com/sign-up)，免费 |
| ✅ **GitHub 账号（可选）** | 用于 Fork/Star 本项目，非必须 |

> 💡 Cloudflare Workers 免费计划每天 10 万次请求，个人使用完全足够。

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

**第 3 步：部署**

1. 点击右上角的 **部署** 按钮
2. 部署成功后，你会得到一个 `workers.dev` 域名：
   ```
   https://github-accelerator.你的子域名.workers.dev
   ```
3. 在浏览器中打开该地址，即可看到加速下载界面 🎉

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

> 或者直接编辑 `wrangler.toml`（但注意不要提交到 Git）：
> ```toml
> [vars]
> GITHUB_TOKEN = "你的_token_在这里"
> ```

---

## 🌐 配置自定义域名（可选）

如果你有自己的域名，可以绑定到 Worker：

1. 在 Cloudflare Dashboard 进入你的 Worker
2. **触发器** → **添加自定义域**
3. 输入你的域名（如 `download.yourdomain.com`）
4. Cloudflare 会自动添加 DNS 记录

---

## ✅ 验证部署

打开浏览器访问你的 Worker 域名，应该能看到一个漂亮的深色主题界面。尝试以下测试：

| 功能 | 测试输入 |
|------|----------|
| Release 下载 | `https://github.com/microsoft/vscode/releases/latest` |
| Raw 文件 | `https://github.com/microsoft/vscode/blob/main/package.json` |
| 仓库 ZIP | `microsoft/vscode` |

如果一切正常，恭喜你 🎉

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

---

## ❓ 常见问题

<details>
<summary><b>部署后页面空白怎么办？</b></summary>
检查 `worker.js` 是否完整复制，尤其是 HTML 部分是否被截断。
</details>

<details>
<summary><b>下载链接点击后报 502？</b></summary>
GitHub Release 的大文件可能被限流，稍后重试即可。也可以配置 GitHub Token 提升配额。
</details>

<details>
<summary><b>如何更新代码？</b></summary>
Dashboard 方式：直接复制新代码覆盖 → 部署；CLI 方式：修改后重新运行 `wrangler deploy`。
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
