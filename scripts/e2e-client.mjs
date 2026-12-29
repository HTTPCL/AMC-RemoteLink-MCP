import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [name, argsJson] = process.argv.slice(2);
const rawArgs = argsJson ?? process.env.E2E_ARGS ?? '{}';
const args = JSON.parse(rawArgs);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  cwd: process.cwd(),
  env: Object.fromEntries(
    Object.entries(process.env).filter((entry) => typeof entry[1] === 'string'),
  ),
  stderr: 'pipe',
});

const client = new Client({ name: 'amc-e2e', version: '1.0.0' });
let stage = 'transport';
try {
  await client.connect(transport);
  stage = 'tool';
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error('MCP 调用超时')), 20000).unref();
  });
  const result = await Promise.race([
    client.callTool({ name, arguments: args }),
    timeout,
  ]);
  const text = (result.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  console.log(
    JSON.stringify({
      ok: !result.isError,
      isError: Boolean(result.isError),
      stage,
      text,
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      ok: false,
      isError: true,
      stage,
      text: error instanceof Error ? error.message : String(error),
    }),
  );
} finally {
  await Promise.race([
    client.close().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
}
