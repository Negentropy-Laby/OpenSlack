import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import MarkdownIt from 'markdown-it';
import { format } from 'prettier';
import { describe, expect, it } from 'vitest';
import { assertMarkdownContent, checkFormattedChanges } from '../../ci/markdown-format.mjs';
import { comparePublicManifests } from '../../ci/compare-public-manifests.mjs';

const service = resolve(import.meta.dirname, '../../../services/notification-delivery');
const read = (path: string) => readFileSync(join(service, path), 'utf8');
const gfm = new MarkdownIt('commonmark').enable('table');

describe('repository formatting and release evidence', () => {
  it('rejects formatter changes to an inline contract and a GFM table', async () => {
    const text = 'The owning_scope value must match `[a-z0-9._-]{1,128}`';
    expect(() => assertMarkdownContent(text, text.replace('._-', '.*-'), 'contract.md')).toThrow(
      /contract.md:1/,
    );
    const bad = await format(text, { parser: 'markdown' });
    expect(bad).not.toContain('[a-z0-9._-]');
    await expect(
      checkFormattedChanges(
        text,
        bad + '\n## Additional change\n',
        { parser: 'markdown' },
        'contract.md',
      ),
    ).rejects.toThrow(/contract.md/);
    expect(() => assertMarkdownContent('turn', 'turr', 'meaning.md')).toThrow();
    for (const original of ['- ' + text + '\n- Existing item\n', text + '. Existing tail.\n']) {
      const candidate = (await format(original, { parser: 'markdown' })).replace(
        'Existing',
        'Revised',
      );
      await expect(
        checkFormattedChanges(original, candidate, { parser: 'markdown' }, 'mixed.md'),
      ).rejects.toThrow(/mixed.md/);
      await expect(
        checkFormattedChanges(
          original,
          original.replace('Existing', 'Revised'),
          { parser: 'markdown' },
          'edited.md',
        ),
      ).resolves.toBeUndefined();
    }
    const table =
      '| Operation | Kind | Capability |\n| --- | --- | --- |\n| `transition(a | b | c)` | worker | record |\n';
    expect(() =>
      assertMarkdownContent(
        table,
        table.replace('| --- | --- | --- |', '| --- | --- | --- | --- | --- |'),
        'ops.md',
      ),
    ).toThrow(/ops.md:1/);
    const brokenTable = await format(table, { parser: 'markdown' });
    const repairedTable = table.replace('a | b | c', 'a\\\\|b\\\\|c');
    await expect(
      checkFormattedChanges(
        table,
        repairedTable + '\nMore details.\n',
        { parser: 'markdown' },
        'ops.md',
      ),
    ).resolves.toBeUndefined();
    await expect(
      checkFormattedChanges(
        table,
        brokenTable + '\nMore details.\n',
        { parser: 'markdown' },
        'ops.md',
      ),
    ).rejects.toThrow();
    const safe = '| Field | Value |\n| --- | --- |\n| abc | **value** |\n';
    const printed = await format(safe, { parser: 'markdown' });
    expect(() => assertMarkdownContent(safe, printed, 'safe.md')).not.toThrow();
  });

  it('preserves the Go contract and every rendered operation mapping', () => {
    const rule = read('design/cdd/vendor-registry.md')
      .split('\n')
      .find((line) => line.includes('**VR-QUERY-16**'))!;
    const regex = /owningScopeRegex\s*= regexp\.MustCompile\(`\^(.+)\$`\)/u.exec(
      read('internal/vendorregistry/domain.go'),
    )![1];
    expect(gfm.render(rule)).toContain('<code>' + regex + '</code>');
    expect(rule).toContain('其 `vendor_ids`');
    expect(rule).toContain('其 `owning_scopes`');
    const source = read('design/cdd/notification-store.md');
    const start = source
      .split('\n')
      .findIndex((line) => line.startsWith('| 操作') && line.includes('capability'));
    expect(start).toBeGreaterThan(-1);
    const table = source.split('\n').slice(start).join('\n').split('\n\n')[0];
    const tokens = gfm.parse(table, {});
    expect(tokens.filter((t) => t.type === 'th_open')).toHaveLength(3);
    const rows = [...gfm.render(table).matchAll(/<tr>\n((?:<td>.*<\/td>\n)+)<\/tr>/gu)].map(
      (match) =>
        [...match[1].matchAll(/<td>(.*?)<\/td>/gu)].map((cell) =>
          cell[1].replace(/<\/?code>/gu, ''),
        ),
    );
    expect(rows).toEqual([
      ['claim', 'worker', 'claim_delivery'],
      ['transition_request(succeed | retry | die)', 'worker', 'record_delivery_result'],
      ['transition_request(replay)', 'operator', 'replay'],
      ['recover_expired_leases', 'system', 'recover_expired_leases'],
      [
        'scoped query_outbox / query_notification / list_dead / list_attempt_history',
        'operator 或 system',
        'read_notifications',
      ],
      ['global query_outbox', 'system', 'read_all_notifications'],
    ]);
  });

  it('verifies both frozen notification receipts as raw bytes', () => {
    for (const [file, digest] of Object.entries({
      'acceptance-report.json': '66785a84705bebb8b5e8ab693cc6e568dee70e75e07f2ea6b23541e90bd3ee0c',
      'ib4-r1-local-report.json':
        'a84174769e287243ae9f28924983dda329997aa35389738eb7099c3933354a96',
    }))
      expect(
        createHash('sha256')
          .update(readFileSync(join(service, 'docs/testing', file)))
          .digest('hex'),
      ).toBe(digest);
  });

  it('uses the source checkout formatting for staged budget projections', async () => {
    const { synchronizeBudgetCompatibility } =
      await import('../../workflow-budget-authority-contracts/compatibility.js');
    const dir = mkdtempSync(join(tmpdir(), 'openslack-budget-layout-'));
    const root = join(dir, 'source');
    const output = join(dir, 'staged');
    const ledger = 'packages/workflows/contracts/workflow-budget-authority/compatibility.json';
    const api = 'services/workflow-control/docs/api/budget-authority-openapi.yaml';
    try {
      for (const path of [api, ledger, ledger.replace('.json', '-history.json')]) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        copyFileSync(resolve(service, '../..', path), join(root, path));
      }
      writeFileSync(join(root, '.editorconfig'), 'root = true\n[*]\nend_of_line = crlf\n');
      writeFileSync(join(root, '.prettierrc'), '{"printWidth":72}');
      const current = JSON.parse(readFileSync(join(root, ledger), 'utf8')).current;
      await synchronizeBudgetCompatibility(root, current, false, output);
      for (const path of [
        api,
        'packages/workflows/src/internal/workflow-budget-compatibility.generated.ts',
      ]) {
        const bytes = readFileSync(join(output, path), 'utf8');
        expect(bytes).toContain('\r\n');
        expect(bytes).not.toMatch(/(?<!\r)\n/u);
      }
      await synchronizeBudgetCompatibility(root, current, true, output);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires each expected platform, the tested commit and identical digest pairs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openslack-native-reports-'));
    try {
      const runners = ['ubuntu-24.04', 'windows-2022'];
      const commit = 'a'.repeat(40);
      const report = {
        schema: 'openslack.public_package_qualification_set.v1',
        testedCommit: commit,
        packages: ['plugin-api', 'plugin-host', 'plugin-testkit', 'sdk'].map((id) => ({
          name: '@openslack/' + id,
          tarballSha256: 'a'.repeat(64),
          manifestSha256: 'b'.repeat(64),
        })),
      };
      for (const runner of runners) {
        const target = join(dir, 'public-pack-digests-' + runner);
        mkdirSync(target);
        writeFileSync(join(target, 'public-pack.json'), JSON.stringify(report));
      }
      expect(() => comparePublicManifests(dir, runners, commit)).not.toThrow();
      expect(() => comparePublicManifests(dir, [...runners, 'macos-15'], commit)).toThrow();
      expect(() => comparePublicManifests(dir, runners, 'b'.repeat(40))).toThrow();
      report.packages[0].manifestSha256 = 'c'.repeat(64);
      writeFileSync(
        join(dir, 'public-pack-digests-windows-2022', 'public-pack.json'),
        JSON.stringify(report),
      );
      expect(() => comparePublicManifests(dir, runners, commit)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
