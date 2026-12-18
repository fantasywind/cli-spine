import { defineCommand, fromJsonSchema } from '../../src/command/index.js';
import { createErrorMap } from '../../src/errors/index.js';
import { createMessages } from '../../src/i18n/index.js';
import { createMcpServer, startMcpStdio } from '../../src/mcp/index.js';
import { defineNamespace } from '../../src/namespace/index.js';

const noisy = defineCommand<null>({
  path: ['noisy'],
  summary: 'Logs to the console while running',
  args: fromJsonSchema({ type: 'object', properties: {} }),
  mcp: true,
  auth: false,
  execute: async () => {
    console.log('LOG-NOISE');
    console.info('INFO-NOISE');
    console.debug('DEBUG-NOISE');
    return { data: { ok: true } };
  },
});

const server = await createMcpServer<null>({
  namespace: defineNamespace({ name: 'acme', envPrefix: 'ACME' }),
  version: '1.0.0',
  commands: [noisy],
  createContext: () => null,
  errorMap: createErrorMap('standard'),
  messages: createMessages('en'),
});
await startMcpStdio(server);
