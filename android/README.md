# AMC Remote Android 客户端

配合仓库根目录的 MCP 服务与自托管中继网关使用：手机通过中继网关接收审批提醒，并在 App 内处理审批台的白名单操作。

## 功能

- 输入网关地址与一次性配对码完成配对（令牌保存在本机 SharedPreferences）
- 审批列表、详情、允许 / 拒绝 / 延后、历史记录
- 设置页（由服务端 `/api/settings/schema` 动态渲染）与预设管理
- 前台服务保持 SSE 连接，收到新审批时发系统通知
- 工具页：轮换访问密钥、停止 daemon 等管理操作

## 构建

要求：

- Android SDK 36（`compileSdk` / `targetSdk`）
- JDK 17+
- 首次构建前在 `android/local.properties` 写入本机 SDK 路径（该文件已在 `.gitignore` 中，不会入库）：
  ```properties
  sdk.dir=/path/to/Android/Sdk
  ```

使用 Android Studio 打开 `android/` 目录，或命令行构建：

```bash
cd android
./gradlew assembleDebug
```

Windows 下改用 `gradlew.bat assembleDebug`。产物位于 `android/app/build/outputs/apk/debug/`。

## 配对流程

1. 在电脑端启动并配置中继（见根目录 README 的「手机审批」章节）。
2. 执行 `amc-remotelink relay pair` 生成一次性配对码。
3. 打开 App，填写网关地址（HTTPS 地址，例如 `https://relay.example.com`）与 8 位配对码，点击配对。

App 默认不预置任何服务器地址，需要用户自行填写。
