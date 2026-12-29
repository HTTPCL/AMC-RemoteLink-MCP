#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGateway } from './gateway.js';

const port = Number(process.env.AMC_RELAY_PORT ?? 45930) || 45930;
const host = process.env.AMC_RELAY_HOST ?? '127.0.0.1';
const dataDir = path.resolve(process.env.AMC_RELAY_DATA ?? './data');
const publicUrl = process.env.AMC_RELAY_PUBLIC_URL ?? 'https://relay.example.com';

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const adminTokenFile = path.join(dataDir, 'admin.token');
let adminToken = process.env.AMC_RELAY_ADMIN_TOKEN ?? '';
if (!adminToken) {
  try {
    adminToken = fs.readFileSync(adminTokenFile, 'utf8').trim();
  } catch {
    // 首次启动时生成
  }
}
if (!adminToken) {
  adminToken = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(adminTokenFile, adminToken, { encoding: 'utf8', mode: 0o600 });
  console.error(`[amc-relay] 已生成管理令牌：${adminTokenFile}`);
}

const log = (msg: string, meta?: Record<string, unknown>): void => {
  console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...(meta ?? {}) }));
};

const gateway = createGateway({
  dataFile: path.join(dataDir, 'state.json'),
  adminToken,
  publicUrl,
  log,
});

const address = await gateway.listen(port, host);
console.log(`[amc-relay] listening on http://${address.host}:${address.port} public=${publicUrl}`);

const shutdown = (): void => {
  log('收到退出信号，正在关闭');
  void gateway.close().finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
