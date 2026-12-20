// Command groups, short and full descriptions, examples, and an update reminder.
// Try: node help-and-update.js   |   node help-and-update.js opp -h   |   node help-and-update.js opp get -h
import { createErrorMap, createMessages, defineNamespace } from 'cli-spine';
import { defineCommand, defineGroup, fromJsonSchema, localSource, runCli } from 'cli-spine/command';
import { createUpdateNotifier } from 'cli-spine/update';

const namespace = defineNamespace({ name: 'kusa', envPrefix: 'KUSA', displayName: 'KusaERP' });
const messages = createMessages('zh-TW');

const get = defineCommand<null>({
  path: ['opportunities', 'get'],
  aliases: [['opp', 'get']],
  summary: '取得商機',
  description: '依編號取得單筆商機，含階段、金額與最近的跟進紀錄。',
  examples: [{ command: 'kusa opp get OPP-001', description: '取得商機 OPP-001' }, 'kusa opp get OPP-001 -o json'],
  args: fromJsonSchema({
    type: 'object',
    properties: { id: { type: 'string', description: '商機編號' } },
    required: ['id'],
  }),
  positionals: ['id'],
  mcp: false,
  execute: async () => ({ data: null }),
});

const whoami = defineCommand<null>({
  path: ['whoami'],
  summary: '目前登入的成員與可用法人',
  args: fromJsonSchema({ type: 'object', properties: {} }),
  mcp: false,
  execute: async () => ({ data: { member: 'demo' }, text: 'demo' }),
});

// The version comes from anywhere: an API response header, or notifier.check(() => fetchLatest()).
const notifier = createUpdateNotifier({ namespace, currentVersion: '0.4.0', messages });
notifier.observe('0.5.0');

process.exitCode = await runCli(process.argv.slice(2), {
  namespace,
  version: '0.4.0',
  sources: localSource([get, whoami]),
  groups: [
    // `opp` reaches every command below `opportunities`, in help and when running.
    defineGroup({ path: ['opportunities'], summary: '商機：查詢、建立、推進、成交', aliases: [['opp']] }),
  ],
  globalFlags: [{ name: 'env', type: 'string', description: '環境：sys-dev、prod', defaultValue: 'sys-dev' }],
  help: { header: '草花日和 KusaERP 命令列工具', footer: '說明文件：https://example.com/kusa' },
  notifier,
  createContext: () => null,
  io: {
    stdout: { write: (text) => void process.stdout.write(text) },
    stderr: { write: (text) => void process.stderr.write(text) },
  },
  output: { defaultFormat: 'table', jsonIndent: 'tty', helpStream: 'stdout', errorFormat: 'auto' },
  errorMap: createErrorMap('standard'),
  messages,
});
