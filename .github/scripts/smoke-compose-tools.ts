// Exercise the bundled service environment mappings with the locally built CI image.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { TOOL_NAMES } from '../../src/tools/catalog.js';

const enabled = 'SIMPLELOGIN_ENABLED_TOOLS';
const disabled = 'SIMPLELOGIN_DISABLED_TOOLS';
const inspection = ['alias_list', 'alias_get', 'alias_activity_list'];
interface BlankIssue {
  setting: typeof enabled | typeof disabled;
  reason: 'blank';
  position: number;
}
const cases: { settings: Record<string, string>; expected: string[] | BlankIssue }[] = [
  { settings: {}, expected: TOOL_NAMES },
  { settings: { [enabled]: inspection.join(',') }, expected: inspection },
  {
    settings: { [disabled]: 'alias_delete' },
    expected: TOOL_NAMES.filter((name) => name !== 'alias_delete'),
  },
  {
    settings: { [enabled]: inspection.join(','), [disabled]: 'alias_activity_list' },
    expected: ['alias_list', 'alias_get'],
  },
  { settings: { [enabled]: '' }, expected: { setting: enabled, reason: 'blank', position: 1 } },
  { settings: { [disabled]: '' }, expected: { setting: disabled, reason: 'blank', position: 1 } },
  { settings: { [enabled]: '   ' }, expected: { setting: enabled, reason: 'blank', position: 1 } },
  {
    settings: { [disabled]: 'alias_get,,alias_list' },
    expected: { setting: disabled, reason: 'blank', position: 2 },
  },
];

const project = `simplelogin-selection-${randomUUID()}`;
const containerNames: string[] = [];
const directory = mkdtempSync(join(tmpdir(), 'simplelogin-selection-'));
const override = join(directory, 'offline.yml');
const envFile = join(directory, 'selection.env');
const dockerEnv = {
  ...getDefaultEnvironment(),
  SL_API_KEY: 'compose-validation',
  MCP_AUTH_TOKEN: 'compose-validation-token',
  SL_API_URL: 'http://127.0.0.1:9',
};

try {
  // Keep the service's environment intact. Neither file may pull a published
  // image or create a network, bind a host port, or reuse an operator container.
  writeFileSync(
    override,
    `services:
  simplelogin-mcp:
    image: simplelogin-mcp:smoke
    networks: !reset []
    network_mode: none
networks: !reset {}
`,
  );
  for (const file of ['docker-compose.yml', 'docker-compose.local.yml']) {
    for (const source of ['env-file', 'process']) {
      for (const { settings, expected } of cases) {
        const container = `${project}-${containerNames.length + 1}`;
        containerNames.push(container);
        const lines =
          source === 'env-file'
            ? Object.entries(settings).map(([key, value]) => `${key}='${value}'`)
            : [];
        writeFileSync(envFile, lines.join('\n'));
        const args = [
          'compose',
          '-p',
          project,
          '--env-file',
          envFile,
          '-f',
          file,
          '-f',
          override,
          'run',
          '--rm',
          '--no-deps',
          '--pull',
          'never',
          '--name',
          container,
          '-T',
          '-e',
          'TRANSPORT=stdio',
          'simplelogin-mcp',
        ];
        const env = source === 'process' ? { ...dockerEnv, ...settings } : dockerEnv;
        if (!Array.isArray(expected)) {
          const child = spawnSync('docker', args, {
            env,
            encoding: 'utf8',
            input: '',
            timeout: 30_000,
          });
          assert.ifError(child.error);
          assert.equal(child.status, 1);
          assert.equal(child.stdout, '');
          const records = child.stderr.split('\n').filter((line) => line.startsWith('{'));
          assert.equal(records.length, 1);
          const record = JSON.parse(records[0]!) as {
            event: string;
            level: string;
            issues: unknown;
          };
          assert.equal(record.event, 'configuration_error');
          assert.equal(record.level, 'error');
          assert.deepEqual(record.issues, [expected]);
          continue;
        }
        const transport = new StdioClientTransport({ command: 'docker', args, env });
        const client = new Client({ name: 'compose-tool-selection', version: '1.0.0' });
        try {
          await client.connect(transport, { timeout: 30_000 });
          const { tools, nextCursor } = await client.listTools();
          assert.equal(nextCursor, undefined);
          assert.deepEqual(
            tools.map((tool) => tool.name),
            expected,
          );
        } finally {
          await client.close();
        }
      }
      process.stdout.write(
        `Passed ${cases.length} tool-selection cases for ${file} via ${source}.\n`,
      );
    }
  }
} finally {
  if (containerNames.length) {
    spawnSync('docker', ['rm', '--force', ...containerNames], { env: dockerEnv, stdio: 'ignore' });
  }
  rmSync(directory, { recursive: true, force: true });
}
