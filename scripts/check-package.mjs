// Pack the package, install the tarball in a clean folder without the optional
// peers, and load every non-peer subpath with import and with require. Then
// typecheck a consumer under a CommonJS/node10 setup (exactOptionalPropertyTypes,
// lib es2020, skipLibCheck false) and under nodenext.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'cli-spine-pack-'));
const run = (cmd, args, cwd) => {
  try {
    return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] }).toString();
  } catch (error) {
    process.stderr.write(`${cmd} ${args.join(' ')} failed:\n${error.stdout?.toString() ?? ''}\n`);
    process.exit(1);
  }
};
try {
  const tarball = run('npm', ['pack', '--silent', '--pack-destination', work], root).trim().split('\n').pop();
  const app = join(work, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'consumer', private: true }));
  run('npm', ['install', '--silent', '--no-audit', '--no-fund', '--omit=peer', join(work, tarball)], app);
  const subpaths = Object.keys(pkg.exports).filter(
    (key) => key !== './package.json' && key !== './zod' && key !== './mcp',
  );
  const names = subpaths.map((key) => (key === '.' ? pkg.name : `${pkg.name}/${key.slice(2)}`));
  writeFileSync(
    join(app, 'esm.mjs'),
    names
      .map(
        (name, i) =>
          `import * as m${i} from '${name}'; if (Object.keys(m${i}).length === 0) throw new Error('empty ${name}');`,
      )
      .join('\n'),
  );
  writeFileSync(
    join(app, 'cjs.cjs'),
    names
      .map((name) => `if (Object.keys(require('${name}')).length === 0) throw new Error('empty ${name}');`)
      .join('\n'),
  );
  run(process.execPath, ['esm.mjs'], app);
  run(process.execPath, ['cjs.cjs'], app);
  // Dual-package: ESM and CJS copies in one process share lock state and error brands.
  writeFileSync(
    join(app, 'dual.mjs'),
    `import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import * as esmLock from '${pkg.name}/lock'; import * as esmCore from '${pkg.name}';
const require = createRequire(import.meta.url);
const cjsLock = require('${pkg.name}/lock'); const cjsCore = require('${pkg.name}');
if (esmLock.withDirLock === cjsLock.withDirLock) throw new Error('expected two copies');
const dir = join(mkdtempSync(join(tmpdir(), 'dual-')), 'x.lock');
await esmLock.withDirLock({ dir, mode: 'staged' }, () => cjsLock.withDirLock({ dir, mode: 'staged' }, async () => undefined));
if (!esmCore.isCliError(new cjsCore.CliError('X', 'm'))) throw new Error('brand not shared');
`,
  );
  run(process.execPath, ['dual.mjs'], app);
  // Typecheck consumers.
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const consumer = names
    .map((name, i) => `import * as m${i} from '${name}';\nexport const k${i}: number = Object.keys(m${i}).length;`)
    .join('\n');
  writeFileSync(
    join(app, 'consumer.ts'),
    `${consumer}\nimport { createErrorMap } from '${pkg.name}';\nexport const map = createErrorMap('standard', { X: { exitCode: 3 } });\n`,
  );
  mkdirSync(join(app, 'node_modules', '@types'), { recursive: true });
  // npm prunes what it did not install, so these are copied again after every install.
  const copyNodeTypes = () => {
    mkdirSync(join(app, 'node_modules', '@types'), { recursive: true });
    cpSync(join(root, 'node_modules', '@types', 'node'), join(app, 'node_modules', '@types', 'node'), {
      recursive: true,
      dereference: true,
    });
    const undici = join(realpathSync(join(root, 'node_modules', '@types', 'node')), '..', '..', 'undici-types');
    cpSync(undici, join(app, 'node_modules', 'undici-types'), { recursive: true, dereference: true });
  };
  copyNodeTypes();
  const configs = {
    'tsconfig.cjs.json': {
      compilerOptions: {
        module: 'commonjs',
        moduleResolution: 'node10',
        ignoreDeprecations: '6.0',
        target: 'es2020',
        lib: ['es2020'],
        strict: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
      },
      files: ['consumer.ts'],
    },
    'tsconfig.nodenext.json': {
      compilerOptions: {
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'es2022',
        strict: true,
        exactOptionalPropertyTypes: false,
        skipLibCheck: true,
        noEmit: true,
        types: ['node'],
      },
      files: ['consumer.ts'],
    },
  };
  for (const [file, config] of Object.entries(configs)) {
    writeFileSync(join(app, file), JSON.stringify(config));
    run(process.execPath, [tsc, '-p', file], app);
  }
  // With the optional peers installed, the MCP and zod entry points load and
  // work from CommonJS too (the CJS build turns `import()` into `require`).
  const peers = ['zod', '@modelcontextprotocol/sdk'].map((name) => `${name}@${pkg.devDependencies[name]}`);
  run('npm', ['install', '--silent', '--no-audit', '--no-fund', ...peers], app);
  copyNodeTypes();
  const peerCheck = (imports) => `${imports}
const ns = core.defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const cmd = command.defineCommand({ path: ['hi'], summary: 'hi', args: zodSpec.fromZod(z.object({ name: z.string() })), mcp: true, execute: async (input) => ({ data: input }) });
const server = await mcp.createMcpServer({ namespace: ns, version: '1.0.0', commands: [cmd], createContext: () => ({}), errorMap: core.createErrorMap('standard'), messages: core.createMessages('en') });
if (typeof server.connect !== 'function') throw new Error('no MCP server');
`;
  const req = (name) => `require('${name}')`;
  writeFileSync(
    join(app, 'peers.cjs'),
    `(async () => {\n${peerCheck(
      `const core = ${req(pkg.name)}; const command = ${req(`${pkg.name}/command`)}; const mcp = ${req(`${pkg.name}/mcp`)}; const zodSpec = ${req(`${pkg.name}/zod`)}; const { z } = require('zod');`,
    )}})().catch((error) => { console.error(error); process.exit(1); });\n`,
  );
  writeFileSync(
    join(app, 'peers.mjs'),
    peerCheck(
      `import * as core from '${pkg.name}'; import * as command from '${pkg.name}/command'; import * as mcp from '${pkg.name}/mcp'; import * as zodSpec from '${pkg.name}/zod'; import { z } from 'zod';`,
    ),
  );
  run(process.execPath, ['peers.cjs'], app);
  run(process.execPath, ['peers.mjs'], app);
  // Types of the peer entry points under both consumer setups.
  writeFileSync(
    join(app, 'peer-consumer.ts'),
    `import { fromZod } from '${pkg.name}/zod';\nimport { createMcpServer } from '${pkg.name}/mcp';\nimport { z } from 'zod';\nexport const spec = fromZod(z.object({ a: z.string() }));\nexport const make: typeof createMcpServer = createMcpServer;\n`,
  );
  for (const [file, config] of Object.entries(configs)) {
    const peerFile = file.replace('.json', '.peers.json');
    writeFileSync(
      join(app, peerFile),
      JSON.stringify({
        ...config,
        // The SDK's own declarations need DOM types; only ours are checked strictly.
        compilerOptions: { ...config.compilerOptions, skipLibCheck: true },
        files: ['peer-consumer.ts'],
      }),
    );
    run(process.execPath, [tsc, '-p', peerFile], app);
  }
  process.stdout.write(
    `package check passed: ${names.length} subpaths (import, require, dual-package, cjs/node10 and nodenext typecheck, MCP and zod with peers)\n`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
