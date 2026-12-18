// Serve the commands marked `mcp: true` as MCP tools over stdio.
import { createErrorMap, createMessages, defineNamespace } from 'cli-spine';
import { defineCommand, fromJsonSchema } from 'cli-spine/command';
import { createMcpServer, startMcpStdio } from 'cli-spine/mcp';

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });

const echo = defineCommand<undefined>({
  path: ['echo'],
  summary: 'Return the text it is given',
  args: fromJsonSchema({
    type: 'object',
    properties: { text: { type: 'string', description: 'What to echo' } },
    required: ['text'],
  }),
  annotations: { readOnly: true, idempotent: true },
  mcp: true,
  execute: async (input) => ({ data: { text: String(input['text']) }, summary: 'Echoed' }),
});

// The tool is named `demo_echo`. Run this file as `demo --mcp` or as its own entry point.
export const serve = async (): Promise<void> => {
  const server = await createMcpServer<undefined>({
    namespace,
    version: '1.0.0',
    commands: [echo],
    createContext: () => undefined,
    errorMap: createErrorMap('standard'),
    messages: createMessages('en'),
  });
  await startMcpStdio(server); // from here on console.log goes to stderr
};
