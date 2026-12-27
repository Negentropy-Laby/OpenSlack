import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkflowSpecDiagnostic } from './workflow-spec.js';
import { compileWorkflowSpec } from './workflow-spec-compiler.js';
import { validateWorkflowSpec } from './workflow-spec-validator.js';
import { workflowCapabilityCatalogDigest } from './workflow-capability.js';

export interface WorkflowDefinitionCatalogEntry {
  workflowId: string;
  version: string;
  status: 'valid' | 'invalid' | 'drift';
  specDigest?: string;
  definitionLockDigest?: string;
  capabilityCatalogDigest: string;
  compilerVersion: string;
  specPath: string;
  modulePath: string;
  diagnostics: readonly WorkflowSpecDiagnostic[];
}

export async function listWorkflowDefinitions(
  rootDir: string,
): Promise<WorkflowDefinitionCatalogEntry[]> {
  const workflowsDir = join(rootDir, '.openslack', 'workflows');
  let entries: string[];
  try {
    entries = await readdir(workflowsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const capabilityCatalogDigest = workflowCapabilityCatalogDigest();
  const results: WorkflowDefinitionCatalogEntry[] = [];
  for (const entry of entries.filter((name) => name.endsWith('.spec.json')).sort()) {
    const specPath = join(workflowsDir, entry);
    const workflowId = entry.slice(0, -'.spec.json'.length);
    const modulePath = join(workflowsDir, `${workflowId}.mjs`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(specPath, 'utf8'));
    } catch {
      results.push({
        workflowId,
        version: '',
        status: 'invalid',
        capabilityCatalogDigest,
        compilerVersion: '',
        specPath,
        modulePath,
        diagnostics: [
          {
            code: 'WORKFLOW_DEFINITION_SPEC_INVALID',
            path: '$',
            message: 'spec file is not valid JSON',
          },
        ],
      });
      continue;
    }
    const validation = validateWorkflowSpec(raw);
    if (!validation.ok || !validation.spec) {
      results.push({
        workflowId,
        version:
          typeof (raw as { version?: unknown })?.version === 'string'
            ? (raw as { version: string }).version
            : '',
        status: 'invalid',
        capabilityCatalogDigest,
        compilerVersion: '',
        specPath,
        modulePath,
        diagnostics: validation.diagnostics,
      });
      continue;
    }
    let compiled;
    try {
      compiled = compileWorkflowSpec(validation.spec, { capabilityCatalogDigest });
    } catch (error) {
      results.push({
        workflowId,
        version: validation.spec.version,
        status: 'invalid',
        capabilityCatalogDigest,
        compilerVersion: '',
        specPath,
        modulePath,
        diagnostics: [
          {
            code: 'WORKFLOW_DEFINITION_COMPILE_FAILED',
            path: '$',
            message: error instanceof Error ? error.message : String(error),
          },
        ],
      });
      continue;
    }
    let moduleMatches = false;
    let moduleError = '';
    try {
      const actual = await readFile(modulePath, 'utf8');
      moduleMatches = actual === compiled.source;
      if (!moduleMatches)
        moduleError = 'compiled module does not match the current spec and compiler';
    } catch {
      moduleError = 'compiled module is missing or unreadable';
    }
    results.push({
      workflowId,
      version: validation.spec.version,
      status: moduleMatches ? 'valid' : 'drift',
      specDigest: compiled.specDigest,
      definitionLockDigest: compiled.definitionLockDigest,
      capabilityCatalogDigest,
      compilerVersion: compiled.compilerVersion,
      specPath,
      modulePath,
      diagnostics: moduleMatches
        ? []
        : [
            {
              code: 'WORKFLOW_DEFINITION_DRIFT',
              path: '$',
              message: moduleError,
            },
          ],
    });
  }
  return results;
}

export async function getWorkflowDefinition(
  rootDir: string,
  workflowId: string,
): Promise<WorkflowDefinitionCatalogEntry | undefined> {
  if (!/^[a-z][a-z0-9-]*$/u.test(workflowId)) {
    throw new Error('WORKFLOW_DEFINITION_ID_INVALID');
  }
  return (await listWorkflowDefinitions(rootDir)).find((entry) => entry.workflowId === workflowId);
}
