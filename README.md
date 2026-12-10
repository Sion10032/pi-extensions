# pi-extensions

sion 的 pi 扩展 monorepo，使用 npm workspaces 管理多个包。

## 开发环境

推荐通过 Nix flake 提供的 devShell（Node.js 24 + git）工作：

```bash
nix develop
```

进入 devShell 后安装依赖：

```bash
npm ci
```

## 命令

在仓库根目录执行：

```bash
npm test          # 运行所有包的测试
npm run typecheck # 类型检查
```

## 包列表

| 包 | 说明 |
| --- | --- |
| [`packages/pi-sessions`](packages/pi-sessions) | 浏览、归档、恢复并继续 pi session（包括其子 agent session） |
| [`packages/pi-processes`](packages/pi-processes) | 托管进程与遗留监听端口的发现、通知与停止 |

## 文档

- [`packages/pi-sessions/README.md`](packages/pi-sessions/README.md)：功能、`/sessions` 键位、归档布局、限制、迁移与开发
- [`packages/pi-processes/README.md`](packages/pi-processes/README.md)：`proc` 工具、`/procs` 面板、配置、安全规则、平台支持与限制
- [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)：第三方来源与许可证

## License

MIT，见 [`LICENSE`](LICENSE)。
