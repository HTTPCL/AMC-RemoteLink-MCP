# 贡献指南

感谢你愿意改进 AMC RemoteLink MCP！

## 开发环境

- Node.js ≥ 24
- npm（首次 `npm install`）
- OpenSSH 客户端（运行相关功能时需要；单元测试不依赖真实 SSH 目标）
- Android 客户端需要 Android SDK 36 与 JDK 17+（仅改动 `android/` 时需要）

```powershell
npm install
npm run typecheck
npm test
npm run build
```

## 提交改动

1. 从 `main` 创建分支，保持改动聚焦。
2. 新增或修改行为时补充对应测试（`test/**/*.test.ts`）；涉及审批、鉴权、超时、执行边界时，请保持 **fail-closed**：异常、超时、连接中断都不能导致命令被静默执行。
3. 提交前确保以下命令全部通过：
   ```powershell
   npm run typecheck
   npm test
   npm run build
   ```
4. 前端（`web/`）保持零构建、零外部依赖；不要在浏览器资源中引入 CDN。

## 安全与隐私

- **不要提交任何真实凭据、令牌、私钥、服务器地址、个人域名或本机用户名/路径。**
- 测试和文档示例请使用占位信息：`example.com`、`203.0.113.x`、`C:\work` 等。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要直接开公开 Issue。
- 新增设置项或工具时，请同步更新 `src/settings/schema.ts`（及需要时的 `src/settings/form_schema.ts`）和 README。

## 代码风格

- TypeScript ESM + `strict`，遵循现有源码风格；相对导入带 `.js` 后缀。
- 面向用户的中文文案保持简洁明确；日志中的敏感字段先脱敏。
- 不随意增加运行时依赖；确需增加时请在 PR 中说明理由与许可证。
