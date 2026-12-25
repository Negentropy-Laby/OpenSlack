#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const chartRoot = join(repoRoot, 'deploy/kubernetes/charts');
const HELM_IMAGE =
  'alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895';
const DIGEST = /@sha256:[0-9a-f]{64}$/u;
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod']);
const LONG_RUNNING_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

function fail(message) {
  process.stderr.write(`k8s:verify: ${message}\n`);
  process.exit(1);
}

function runHelm(args) {
  const useDirect = typeof process.env.HELM_BIN === 'string' && process.env.HELM_BIN.length > 0;
  const command = useDirect ? process.env.HELM_BIN : 'docker';
  const commandArgs = useDirect
    ? args
    : [
        'run',
        '--rm',
        '--network',
        'none',
        '-v',
        `${repoRoot}:/repo:ro`,
        '-w',
        '/repo',
        HELM_IMAGE,
        ...args,
      ];
  return spawnSync(command, commandArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function helmOrFail(args, label) {
  const result = runHelm(args);
  if (result.error) fail(`${label}: ${result.error.message}`);
  if (result.status !== 0) {
    fail(
      `${label} failed (exit ${String(result.status)}):\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    );
  }
  return result.stdout ?? '';
}

function parseDocuments(rendered, label) {
  const parsed = parseAllDocuments(rendered).map((document) => {
    if (document.errors.length > 0) {
      fail(`${label}: invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    return document.toJS();
  });
  return parsed.filter((document) => document !== null && document !== undefined);
}

function checkWorkload(doc, errors) {
  const name = `${doc.kind}/${doc.metadata?.name ?? '<missing>'}`;
  let podSpec;
  if (doc.kind === 'Pod') podSpec = doc.spec;
  else if (doc.kind === 'CronJob') podSpec = doc.spec?.jobTemplate?.spec?.template?.spec;
  else podSpec = doc.spec?.template?.spec;
  if (!podSpec || typeof podSpec !== 'object') {
    errors.push(`${name}: missing Pod template spec`);
    return;
  }
  for (const field of ['hostNetwork', 'hostPID', 'hostIPC']) {
    if (podSpec[field] === true) errors.push(`${name}: ${field} must not be enabled`);
  }
  if (podSpec.automountServiceAccountToken !== false) {
    errors.push(`${name}: automountServiceAccountToken must be false`);
  }
  if (podSpec.enableServiceLinks !== false) {
    errors.push(`${name}: enableServiceLinks must be false for closed environment config loaders`);
  }
  if (typeof podSpec.serviceAccountName !== 'string' || podSpec.serviceAccountName.length === 0) {
    errors.push(`${name}: explicit serviceAccountName is required`);
  }
  for (const volume of podSpec.volumes ?? []) {
    if (volume.hostPath !== undefined) errors.push(`${name}: hostPath volumes are forbidden`);
  }
  const podSecurity = podSpec.securityContext ?? {};
  if (podSecurity.runAsNonRoot !== true) errors.push(`${name}: pod runAsNonRoot must be true`);
  if (!Number.isInteger(podSecurity.runAsUser) || podSecurity.runAsUser <= 0) {
    errors.push(`${name}: pod runAsUser must be a positive non-root UID`);
  }
  if (podSecurity.seccompProfile?.type !== 'RuntimeDefault') {
    errors.push(`${name}: pod seccompProfile must be RuntimeDefault`);
  }
  const containers = [...(podSpec.initContainers ?? []), ...(podSpec.containers ?? [])];
  if (containers.length === 0) errors.push(`${name}: no containers found`);
  for (const container of containers) {
    const cname = `${name}/${container.name ?? '<missing>'}`;
    if (typeof container.image !== 'string' || !DIGEST.test(container.image)) {
      errors.push(`${cname}: image must use an immutable @sha256 digest`);
    }
    const security = container.securityContext ?? {};
    if (security.privileged === true) errors.push(`${cname}: privileged is forbidden`);
    if (security.allowPrivilegeEscalation !== false) {
      errors.push(`${cname}: allowPrivilegeEscalation must be false`);
    }
    if (security.readOnlyRootFilesystem !== true) {
      errors.push(`${cname}: readOnlyRootFilesystem must be true`);
    }
    if (security.capabilities?.drop?.includes('ALL') !== true) {
      errors.push(`${cname}: capabilities.drop must include ALL`);
    }
    if (security.runAsNonRoot !== true) {
      errors.push(`${cname}: container runAsNonRoot must be true`);
    }
    if (
      !Number.isInteger(security.runAsUser) ||
      security.runAsUser <= 0 ||
      security.runAsUser === 0
    ) {
      errors.push(`${cname}: container runAsUser must be a positive non-root UID`);
    }
    const resources = container.resources ?? {};
    for (const section of ['requests', 'limits']) {
      if (
        typeof resources[section]?.cpu !== 'string' ||
        resources[section].cpu.length === 0 ||
        typeof resources[section]?.memory !== 'string' ||
        resources[section].memory.length === 0
      ) {
        errors.push(`${cname}: resources.${section}.cpu and memory are required`);
      }
    }
    if (LONG_RUNNING_KINDS.has(doc.kind)) {
      for (const probe of ['startupProbe', 'readinessProbe', 'livenessProbe']) {
        if (!container[probe]) errors.push(`${cname}: ${probe} is required`);
      }
    }
  }
}

function verifyChart(chartDir) {
  const chartRel = `deploy/kubernetes/charts/${chartDir}`;
  const chartPath = join(chartRoot, chartDir);
  const chart = parse(readFileSync(join(chartPath, 'Chart.yaml'), 'utf8'));
  const errors = [];
  if (chart?.apiVersion !== 'v2') errors.push('Chart.yaml apiVersion must be v2');
  if (chart?.name !== chartDir) errors.push('Chart.yaml name must match its directory');
  if (typeof chart?.version !== 'string' || !/^\d+\.\d+\.\d+/u.test(chart.version)) {
    errors.push('Chart.yaml version must be semver');
  }
  const schemaPath = join(chartPath, 'values.schema.json');
  if (!existsSync(schemaPath)) errors.push('values.schema.json is required');
  if (!existsSync(join(chartPath, 'values.yaml'))) errors.push('values.yaml is required');
  if (!existsSync(join(chartPath, 'templates/networkpolicy.yaml'))) {
    errors.push('templates/networkpolicy.yaml is required');
  }

  helmOrFail(['lint', chartRel], `${chartDir} lint`);
  const defaultRendered = helmOrFail(
    ['template', 'qualification', chartRel, '--namespace', 'openslack-qualification'],
    `${chartDir} default template`,
  );
  const docs = parseDocuments(defaultRendered, `${chartDir} default render`);
  const kinds = new Set();
  const names = new Set();
  for (const doc of docs) {
    const key = `${doc.apiVersion ?? '<missing>'}/${doc.kind ?? '<missing>'}`;
    kinds.add(doc.kind);
    if (doc.kind === 'Secret')
      errors.push(`Secret/${doc.metadata?.name}: charts must not create Secrets`);
    const identity = `${doc.kind}/${doc.metadata?.name}`;
    if (names.has(identity)) errors.push(`duplicate rendered object ${identity}`);
    names.add(identity);
    if (doc.kind === 'Service' && !['ClusterIP', undefined].includes(doc.spec?.type)) {
      errors.push(`${identity}: only ClusterIP Services are allowed by default`);
    }
    if (doc.kind === 'ServiceAccount' && doc.automountServiceAccountToken !== false) {
      errors.push(`${identity}: automountServiceAccountToken must be false`);
    }
    if (doc.kind === 'StatefulSet') {
      if (doc.spec?.replicas !== 1) {
        errors.push(`${identity}: qualification StatefulSets must pin replicas to 1`);
      }
      if (typeof doc.spec?.serviceName !== 'string' || doc.spec.serviceName.length === 0) {
        errors.push(`${identity}: StatefulSet requires an explicit serviceName`);
      }
      if (
        !Array.isArray(doc.spec?.volumeClaimTemplates) ||
        doc.spec.volumeClaimTemplates.length === 0
      ) {
        errors.push(`${identity}: StatefulSet requires declarative volumeClaimTemplates`);
      }
    }
    if (WORKLOAD_KINDS.has(doc.kind)) checkWorkload(doc, errors);
    if (key.startsWith('<missing>')) errors.push(`${identity}: missing apiVersion or kind`);
  }
  if (!kinds.has('NetworkPolicy')) errors.push('default render must include a NetworkPolicy');
  const values = parse(readFileSync(join(chartPath, 'values.yaml'), 'utf8'));
  if (chartDir === 'workflow-runner') {
    const runner = docs.find((doc) => doc.kind === 'StatefulSet');
    const environment = new Map(
      (runner?.spec?.template?.spec?.containers ?? [])
        .flatMap((container) => container.env ?? [])
        .map((entry) => [entry.name, entry.value]),
    );
    const expectedOrigins = new Map([
      [
        'WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ORIGIN',
        'http://workflow-runner.openslack-qualification.svc.cluster.local:8081',
      ],
      [
        'WORKFLOW_RUNNER_CONTROL_V2_BUDGET_ORIGIN',
        'http://workflow-control-budget.openslack-qualification.svc.cluster.local:8085',
      ],
      [
        'WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ORIGIN',
        'http://workflow-control-authority.openslack-qualification.svc.cluster.local:8082',
      ],
    ]);
    for (const [name, expected] of expectedOrigins) {
      if (environment.get(name) !== expected) {
        errors.push(
          `workflow-runner ${name} must target the release namespace, expected ${expected}`,
        );
      }
    }
  }
  const jobs = docs.filter((doc) => doc.kind === 'Job');
  if (
    values?.migration?.enabled !== false &&
    (jobs.length === 0 ||
      !jobs.some((job) => {
        const hook = String(job.metadata?.annotations?.['helm.sh/hook'] ?? '');
        return hook.includes('pre-install') && hook.includes('pre-upgrade');
      }))
  ) {
    errors.push('default render must include a pre-install/pre-upgrade migration Job');
  }

  const optInArgs = [
    'template',
    'qualification-with-optional',
    chartRel,
    '--namespace',
    'openslack-qualification',
  ];
  if (values?.serviceMonitor?.enabled === false)
    optInArgs.push('--set', 'serviceMonitor.enabled=true');
  if (values?.prometheusRule?.enabled === false)
    optInArgs.push('--set', 'prometheusRule.enabled=true');
  if (values?.authority?.enabled === false) optInArgs.push('--set', 'authority.enabled=true');
  if (values?.hostModule?.enabled === false) optInArgs.push('--set', 'hostModule.enabled=true');
  if (values?.budgetAuthority?.enabled === false)
    optInArgs.push('--set', 'budgetAuthority.enabled=true');
  if (optInArgs.includes('--set')) {
    const optionalRendered = helmOrFail(optInArgs, `${chartDir} optional CRD template`);
    const optionalDocs = parseDocuments(optionalRendered, `${chartDir} optional render`);
    for (const doc of optionalDocs) {
      const identity = `${doc.kind}/${doc.metadata?.name}`;
      if (doc.kind === 'Service' && !['ClusterIP', undefined].includes(doc.spec?.type)) {
        errors.push(`${identity}: only ClusterIP Services are allowed by default`);
      }
      if (WORKLOAD_KINDS.has(doc.kind)) checkWorkload(doc, errors);
    }
    if (
      values?.serviceMonitor?.enabled === false &&
      !optionalDocs.some((doc) => doc.kind === 'ServiceMonitor')
    ) {
      errors.push('serviceMonitor.enabled=true did not render a ServiceMonitor');
    }
    if (
      values?.prometheusRule?.enabled === false &&
      !optionalDocs.some((doc) => doc.kind === 'PrometheusRule')
    ) {
      errors.push('prometheusRule.enabled=true did not render a PrometheusRule');
    }
  }

  const badImage = runHelm([
    'template',
    'qualification-bad-image',
    chartRel,
    '--namespace',
    'openslack-qualification',
    '--set',
    'image.digest=latest',
  ]);
  if (badImage.status === 0) {
    errors.push('values.schema.json accepted mutable image.digest=latest');
  }

  if (errors.length > 0) {
    fail(`${chartDir} policy violations:\n- ${errors.join('\n- ')}`);
  }
  return { chartDir, objects: docs.length, kinds: [...kinds].filter(Boolean).sort() };
}

const charts = readdirSync(chartRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(chartRoot, entry.name, 'Chart.yaml')))
  .map((entry) => entry.name)
  .sort();
if (charts.length === 0) fail('no Helm charts found');

const results = charts.map(verifyChart);
for (const result of results) {
  process.stdout.write(
    `verified ${result.chartDir}: ${result.objects} objects [${result.kinds.join(', ')}]\n`,
  );
}
process.stdout.write(`Kubernetes deployment contract verified for ${results.length} chart(s).\n`);

const crdRoot = join(repoRoot, 'deploy/kubernetes/crds');
const crdFiles = existsSync(crdRoot)
  ? readdirSync(crdRoot)
      .filter((name) => /\.ya?ml$/u.test(name))
      .sort()
  : [];
let workflowRunCRDs = 0;
for (const file of crdFiles) {
  const docs = parseDocuments(readFileSync(join(crdRoot, file), 'utf8'), `CRD ${file}`);
  for (const doc of docs) {
    if (doc.kind !== 'CustomResourceDefinition') continue;
    const kind = doc.spec?.names?.kind;
    if (kind === 'WorkflowDefinition') {
      fail(`${file}: WorkflowDefinition CRD is forbidden; Git remains definition authority`);
    }
    if (kind === 'WorkflowRun') {
      const version = doc.spec?.versions?.find((entry) => entry.name === 'v1alpha1');
      const fields = version?.schema?.openAPIV3Schema?.properties?.spec?.required ?? [];
      const required = [
        'workspaceId',
        'runId',
        'workflowDigest',
        'specDigest',
        'bundleDigest',
        'authorityRevision',
      ];
      if (
        doc.spec?.group !== 'workflow.openslack.dev' ||
        doc.spec?.scope !== 'Namespaced' ||
        doc.spec?.names?.plural !== 'workflowruns' ||
        version?.served !== true ||
        version?.storage !== true ||
        !required.every((field) => fields.includes(field)) ||
        version?.subresources?.status === undefined
      ) {
        fail(`${file}: WorkflowRun CRD contract drifted`);
      }
      workflowRunCRDs += 1;
    }
  }
}
if (workflowRunCRDs !== 1) fail(`expected one WorkflowRun CRD, found ${workflowRunCRDs}`);
process.stdout.write('Kubernetes CRD contract verified for WorkflowRun v1alpha1.\n');

const rbacRoot = join(repoRoot, 'deploy/kubernetes/rbac');
const rbacFiles = existsSync(rbacRoot)
  ? readdirSync(rbacRoot)
      .filter((name) => /\.ya?ml$/u.test(name))
      .sort()
  : [];
let operatorRoles = 0;
let operatorBindings = 0;
const allowedOperatorRules = new Set([
  'workflow.openslack.dev|workflowruns|get,list,watch,update,patch',
  'workflow.openslack.dev|workflowruns/status|get,update,patch',
  'batch|jobs|get,list,watch,create,update,patch,delete',
  '|pods,events|get,list,watch',
]);
for (const file of rbacFiles) {
  const docs = parseDocuments(readFileSync(join(rbacRoot, file), 'utf8'), `RBAC ${file}`);
  for (const doc of docs) {
    if (doc.kind === 'ClusterRole' || doc.kind === 'ClusterRoleBinding') {
      fail(`${file}: cluster-scoped operator RBAC is forbidden`);
    }
    if (doc.kind === 'ServiceAccount') {
      if (
        doc.metadata?.name !== 'workflow-operator' ||
        doc.automountServiceAccountToken !== false
      ) {
        fail(`${file}: operator ServiceAccount contract drifted`);
      }
    }
    if (doc.kind === 'Role') {
      if (
        doc.metadata?.name !== 'workflow-operator' ||
        doc.metadata?.namespace !== 'openslack-system'
      ) {
        fail(`${file}: operator Role identity drifted`);
      }
      for (const rule of doc.rules ?? []) {
        const groups = rule.apiGroups ?? [];
        const resources = rule.resources ?? [];
        const verbs = rule.verbs ?? [];
        if (
          groups.includes('*') ||
          resources.includes('*') ||
          verbs.includes('*') ||
          resources.some((resource) => String(resource).startsWith('secrets')) ||
          !allowedOperatorRules.has(`${groups.join(',')}|${resources.join(',')}|${verbs.join(',')}`)
        ) {
          fail(`${file}: operator Role contains forbidden or unreviewed permissions`);
        }
      }
      operatorRoles += 1;
    }
    if (doc.kind === 'RoleBinding') {
      if (
        doc.roleRef?.kind !== 'Role' ||
        doc.roleRef?.name !== 'workflow-operator' ||
        doc.metadata?.namespace !== 'openslack-system' ||
        doc.subjects?.length !== 1 ||
        doc.subjects[0]?.kind !== 'ServiceAccount' ||
        doc.subjects[0]?.name !== 'workflow-operator'
      ) {
        fail(
          `${file}: operator RoleBinding must bind only the namespaced ServiceAccount to a Role`,
        );
      }
      operatorBindings += 1;
    }
  }
}
if (operatorRoles !== 1 || operatorBindings !== 1) {
  fail(
    `expected one workflow-operator Role and RoleBinding, found ${operatorRoles}/${operatorBindings}`,
  );
}
process.stdout.write('Kubernetes least-privilege RBAC verified for workflow-operator.\n');
