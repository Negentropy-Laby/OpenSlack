import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function comparePublicManifests(root, runners, commit) {
  if (
    !runners.includes('ubuntu-24.04') ||
    !runners.includes('windows-2022') ||
    new Set(runners).size !== runners.length ||
    !runners.every((name) => /^[a-z0-9][a-z0-9.-]*$/u.test(name)) ||
    !/^[0-9a-f]{40}$/u.test(commit)
  ) {
    throw new Error('Invalid platform set or tested commit');
  }
  const expected = runners.map((runner) => 'public-pack-digests-' + runner).sort();
  const entries = readdirSync(root, { withFileTypes: true });
  if (
    entries.some((entry) => !entry.isDirectory()) ||
    JSON.stringify(entries.map((entry) => entry.name).sort()) !== JSON.stringify(expected)
  ) {
    throw new Error('Downloaded artifacts differ from the expected runner set');
  }
  let baseline;
  for (const artifact of expected) {
    const bytes = readFileSync(join(root, artifact, 'public-pack.json'));
    const report = JSON.parse(bytes.toString('utf8'));
    if (
      report.testedCommit !== commit ||
      report.schema !== 'openslack.public_package_qualification_set.v1' ||
      report.packages?.length !== 4 ||
      JSON.stringify(report.packages.map((p) => p.name).sort()) !==
        JSON.stringify([
          '@openslack/plugin-api',
          '@openslack/plugin-host',
          '@openslack/plugin-testkit',
          '@openslack/sdk',
        ]) ||
      !report.packages.every(
        (p) => /^[a-f0-9]{64}$/u.test(p.tarballSha256) && /^[a-f0-9]{64}$/u.test(p.manifestSha256),
      )
    ) {
      throw new Error('Incomplete or stale public package report for ' + artifact);
    }
    if (baseline && !baseline.equals(bytes))
      throw new Error('Public package manifests differ for ' + artifact);
    baseline = bytes;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  comparePublicManifests(
    process.argv[2],
    JSON.parse(process.env.PUBLIC_PACK_RUNNERS),
    process.env.TESTED_COMMIT,
  );
}
