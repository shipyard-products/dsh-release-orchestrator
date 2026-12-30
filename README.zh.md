[English](./README.md) | [简体中文](./README.zh.md)

# Release Orchestrator

面向五个支持平台的 DSH 发布编排插件，提供可追溯的预检、执行和人工审批流程。

![XWorkmate v1.2.7](https://img.shields.io/badge/XWorkmate-v1.2.7-1455aa) ![DSH 0.4.0-rc.1](https://img.shields.io/badge/DSH-0.4.0--rc.1-1455aa) ![Apache-2.0 AND MITNC](https://img.shields.io/badge/License-Apache--2.0%20AND%20MITNC-087554) ![No-Anthropic runtime](https://img.shields.io/badge/No--Anthropic-runtime-087554) ![Desktop / Cloud-Web](https://img.shields.io/badge/Desktop-Cloud--Web-485569)

## 插件展示截图

![XWorkmate 中的发布编排插件](./docs/screenshots/overview.png)

XWorkmate.app 内置运行时 · Desktop · 隔离演示环境

## 插件特性

- 覆盖预检、异步发布任务、状态查询、断点续跑、发布验证和人工审批公告。
- 执行不可变发布检查，并在输出中拦截 Token 与私钥。
- 提供 DSH 主机路由与 Web 面板；平台范围限 macOS、Windows、Linux、iOS 和 Android。
- 插件配置不保存发布凭据，生产变更前要求先进行 dry-run。

## 安装与启用

```sh
dsh plugin add @ai-workspace-lab/dsh-release-orchestrator
```

在 DSH Market（`dshmarket`）搜索包名，安装到当前配置并启用。手动注册可使用包内 `cordis.patch.yml`；默认配置不需要凭据。

```yaml
plugins:
  - id: release-orchestrator
    name: '@ai-workspace-lab/dsh-release-orchestrator'
    enabled: true
    config:
      defaultBackend: hybrid-local-remote
      excludeHarmonyOs: true
      supportedPlatforms: [macos, windows, linux, ios, android]
```

## 兼容性矩阵

| 组件 | 目标 |
| --- | --- |
| DSH | 0.4.0-rc.1 |
| XWorkmate | v1.2.7 |
| Node.js | ≥22.18 |
| Desktop | 通过本地 DSH 主机支持 |
| Cloud-Web | 包含 Web 面板与主机路由；待按部署环境验证 |

## 协议与合规声明

本 DSH 插件包原创代码拟采用 [Apache-2.0](./packages/dsh-plugin/LICENSE) AND [LicenseRef-MITNC-1.0](./packages/dsh-plugin/LICENSE-MITNC-1.0)。MITNC 附加条款为 source-available 许可，限制 Anthropic 及其关联方；该组合协议不属于 OSI 认可的开源许可。上游和第三方许可保持不变。此 DSH 插件包没有 Anthropic SDK 或模型依赖。更大范围的 monorepo 另含可选 Claude Code 宿主适配器，位于本包范围之外，已披露供合规审查。示例配置不含明文密钥。

## 关于 XWorkmate


Powered by [XWork Technologies 官网](https://xworktech.com/)

[XWorkmate](https://xworktech.com/products/xworkmate/) 是 DeepSeek Harness 开源发行版。本可选 DSH 插件面向 XWorkmate v1.2.7 和 DSH 0.4.0-rc.1，提供发布工作流工具。

Desktop / Cloud-Web · Apache-2.0 + MITNC-1.0 · No-Anthropic (DSH plugin)

## 更多文档

Monorepo README 和 `integrations/shared/SKILL.md` 说明更广泛的宿主集成与发布流程约定。
