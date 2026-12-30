[English](./README.md) | [简体中文](./README.zh.md)

# Release Orchestrator

A DSH plugin for gated, traceable release orchestration across five supported platforms.

![XWorkmate v1.2.7](https://img.shields.io/badge/XWorkmate-v1.2.7-1455aa) ![DSH 0.4.0-rc.1](https://img.shields.io/badge/DSH-0.4.0--rc.1-1455aa) ![Apache-2.0 AND MITNC](https://img.shields.io/badge/License-Apache--2.0%20AND%20MITNC-087554) ![No-Anthropic runtime](https://img.shields.io/badge/No--Anthropic-runtime-087554) ![Desktop / Cloud-Web](https://img.shields.io/badge/Desktop-Cloud--Web-485569)

## Showcase

![Release Orchestrator in XWorkmate](./docs/screenshots/overview.png)

XWorkmate.app runtime · Desktop · isolated demo profile

## Features

- Coordinates preflight, async release jobs, status, resume, verification, and human-gated announcements.
- Applies immutable release checks and fail-closed redaction to tokens and private keys.
- Provides DSH host routes and web panels; platform validation is restricted to macOS, Windows, Linux, iOS, and Android.
- Keeps release credentials out of plugin configuration and requires dry-run before production mutations.

## Installation

```sh
dsh plugin add @ai-workspace-lab/dsh-release-orchestrator
```

In DSH Market (`dshmarket`), search for the package, install it in the active profile, then enable it. Manual registration uses the bundled `cordis.patch.yml`; the plugin's defaults require no credentials.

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

## Compatibility

| Component | Target |
| --- | --- |
| DSH | 0.4.0-rc.1 |
| XWorkmate | v1.2.7 |
| Node.js | ≥22.18 |
| Desktop | Supported through the local DSH host |
| Cloud-Web | Web panel and host routes are included; deployment-specific validation is pending |

## License & Compliance

Original DSH plugin package code is proposed under [Apache-2.0](./packages/dsh-plugin/LICENSE) AND [LicenseRef-MITNC-1.0](./packages/dsh-plugin/LICENSE-MITNC-1.0). The MITNC addendum is source-available and restricts Anthropic and its affiliates; this combined license is not OSI-approved open source. Upstream and third-party licenses remain unchanged. The DSH plugin package has no Anthropic SDK or model dependency. The wider monorepo has an optional Claude Code host adapter outside this package scope; this integration is disclosed for compliance review. No plaintext secrets are included in the example configuration.

## About XWorkmate


Powered by [XWork Technologies 官网](https://xworktech.com/)

[XWorkmate](https://xworktech.com/products/xworkmate/) is an open-source DeepSeek Harness distribution. This optional DSH plugin targets XWorkmate v1.2.7 with DSH 0.4.0-rc.1 and provides release workflow tools.

Desktop / Cloud-Web · Apache-2.0 + MITNC-1.0 · No-Anthropic (DSH plugin)

## Further documentation

The monorepo README and `integrations/shared/SKILL.md` describe the broader host integrations and release workflow contract.
