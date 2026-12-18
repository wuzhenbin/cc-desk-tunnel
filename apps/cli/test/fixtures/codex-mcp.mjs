import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === 'initialize')
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'client-test', version: '1' },
    };
  if (method === 'tools/list')
    result = {
      tools: [
        {
          name: 'sample',
          description: 'Read the test input',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  if (method === 'tools/call')
    result = {
      content: [{ type: 'text', text: 'client-mcp-' + readFileSync(process.argv[2], 'utf8') }],
    };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
