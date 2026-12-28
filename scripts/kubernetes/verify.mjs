#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, parseAllDocuments } from 'yaml';
import { selectHelmInvocation } from './helm-command.mjs';
import {
  dnsOnlyEgressErrors,
  findUniqueDeploymentBySuffix,
  scalarStringErrors,
} from './verify-rules.mjs';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const chartRoot = join(repoRoot, 'deploy/kubernetes/charts');
const DIGEST = /@sha256:[0-9a-f]{64}$/u;
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob', 'Pod']);
const LONG_RUNNING_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet']);

function fail(message) {
  process.stderr.write(`k8s:verify: ${message}\n`);
  process.exit(1);
}

function runHelm(args) {
  const invocation = selectHelmInvocation(args, {
    repoRoot,
    helmBin: process.env.HELM_BIN,
  });
  return spawnSync(invocation.command, invocation.args, {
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
    const runnerService = docs.find(
      (doc) => doc.kind === 'Service' && doc.metadata?.name === runner?.metadata?.name,
    );
    const environment = new Map(
      (runner?.spec?.template?.spec?.containers ?? [])
        .flatMap((container) => container.env ?? [])
        .map((entry) => [entry.name, entry.value]),
    );
    const namespace = 'openslack-qualification';
    const controlDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'companion-control',
          'deploy/kubernetes/charts/workflow-control',
          '--namespace',
          namespace,
          '--set',
          'authority.enabled=true',
          '--set',
          'budgetAuthority.enabled=true',
        ],
        'workflow-control companion render',
      ),
      'workflow-control companion render',
    );
    const serviceOrigin = (service) =>
      `http://${service.metadata.name}.${namespace}.svc.cluster.local:${service.spec.ports[0].port}`;
    const budgetService = controlDocs.find(
      (doc) => doc.kind === 'Service' && doc.metadata?.name === 'workflow-control-budget',
    );
    const authorityService = controlDocs.find(
      (doc) => doc.kind === 'Service' && doc.metadata?.name === 'workflow-control-authority',
    );
    if (!runnerService || !budgetService || !authorityService) {
      errors.push('workflow-runner origin verification could not resolve rendered Services');
    } else {
      const expectedOrigins = new Map([
        ['WORKFLOW_RUNNER_CONTROL_V2_RUNTIME_DELIVERY_ORIGIN', serviceOrigin(runnerService)],
        ['WORKFLOW_RUNNER_CONTROL_V2_BUDGET_ORIGIN', serviceOrigin(budgetService)],
        ['WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_ORIGIN', serviceOrigin(authorityService)],
      ]);
      for (const [name, expected] of expectedOrigins) {
        if (environment.get(name) !== expected) {
          errors.push(
            `workflow-runner ${name} must match its rendered Service endpoint ${expected}`,
          );
        }
      }
    }
    const controlEnvironment = (name) =>
      new Map(
        (
          controlDocs.find((doc) => doc.kind === 'Deployment' && doc.metadata?.name === name)?.spec
            ?.template?.spec?.containers ?? []
        )
          .flatMap((container) => container.env ?? [])
          .map((entry) => [entry.name, entry.value]),
      );
    const authorityEnvironment = controlEnvironment('workflow-control-authority');
    const budgetEnvironment = controlEnvironment('workflow-control-budget');
    if (
      environment.get('WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID') !==
        authorityEnvironment.get('WORKFLOW_CONTROL_AUTHORITY_WORKSPACE_ID') ||
      environment.get('WORKFLOW_RUNNER_CONTROL_WORKSPACE_ID') !==
        budgetEnvironment.get('WORKFLOW_CONTROL_BUDGET_AUTHORITY_WORKSPACE_ID') ||
      environment.get('WORKFLOW_RUNNER_CONTROL_V2_BUDGET_CALLER_ID') !==
        budgetEnvironment.get('WORKFLOW_CONTROL_BUDGET_AUTHORITY_CALLER_ID') ||
      environment.get('WORKFLOW_RUNNER_CONTROL_V2_RUN_AUTHORITY_CALLER_ID') !==
        authorityEnvironment.get('WORKFLOW_CONTROL_AUTHORITY_CALLER_ID')
    ) {
      errors.push(
        'workflow-runner default workspace/caller identities must match rendered workflow-control defaults',
      );
    }
    if (
      environment.get('WORKFLOW_RUNNER_CONTROL_NETWORK_MODE') !== 'internal' ||
      environment.get('WORKFLOW_RUNNER_CONTROL_ORIGIN_POLICY') !== 'cluster-service-v1'
    ) {
      errors.push('workflow-runner default must use the bounded internal cluster-service profile');
    }
    const metadataDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'runner-metadata',
          chartRel,
          '--namespace',
          namespace,
          '--set',
          'serviceAccount.annotations.role=runner',
        ],
        'workflow-runner ServiceAccount annotations render',
      ),
      'workflow-runner ServiceAccount annotations render',
    );
    const account = metadataDocs.find((doc) => doc.kind === 'ServiceAccount');
    if (account?.metadata?.annotations?.role !== 'runner') {
      errors.push('workflow-runner dropped serviceAccount.annotations');
    }
    const emptyPeerDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'runner-empty-peers',
          chartRel,
          '--namespace',
          namespace,
          '--set-json',
          'networkPolicy.egressPeers=[]',
        ],
        'workflow-runner empty egress peers render',
      ),
      'workflow-runner empty egress peers render',
    );
    const emptyPolicy = emptyPeerDocs.find((doc) => doc.kind === 'NetworkPolicy');
    for (const problem of dnsOnlyEgressErrors(emptyPolicy)) {
      errors.push(`workflow-runner empty egressPeers: ${problem}`);
    }
  }
  {
    const emptyIngressDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'empty-ingress',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set-json',
          'networkPolicy.ingressPeers=[]',
        ],
        `${chartDir} empty ingress peers render`,
      ),
      `${chartDir} empty ingress peers render`,
    );
    const policy = emptyIngressDocs.find((doc) => doc.kind === 'NetworkPolicy');
    if (
      !policy ||
      Object.hasOwn(policy.spec ?? {}, 'ingress') ||
      !Array.isArray(policy.spec?.policyTypes) ||
      !policy.spec.policyTypes.includes('Ingress')
    ) {
      errors.push(
        `${chartDir} empty ingressPeers must render explicit Ingress denial, not from: []`,
      );
    }
  }
  if (chartDir === 'workflow-control') {
    const disabledDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'authority-disabled-mode',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          'authority.enabled=true',
          '--set',
          'authority.mode=disabled',
          '--set',
          'budgetAuthority.enabled=true',
          '--set',
          'budgetAuthority.mode=disabled',
        ],
        'workflow-control authority disabled schema render',
      ),
      'workflow-control authority disabled schema render',
    );
    if (disabledDocs.some((doc) => String(doc.metadata?.name ?? '').includes('host-module'))) {
      errors.push('workflow-control rendered the undelivered host-module component');
    }
    const disabledDeployments = disabledDocs.filter((doc) => doc.kind === 'Deployment');
    for (const [suffix, bearerName] of [
      ['-authority', 'WORKFLOW_CONTROL_AUTHORITY_BEARER_TOKEN_SHA256'],
      ['-budget', 'WORKFLOW_CONTROL_BUDGET_AUTHORITY_BEARER_TOKEN_SHA256'],
    ]) {
      const deployment = disabledDeployments.find((doc) =>
        String(doc.metadata?.name ?? '').endsWith(suffix),
      );
      const names = new Set(
        (deployment?.spec?.template?.spec?.containers ?? [])
          .flatMap((container) => container.env ?? [])
          .map((entry) => entry.name),
      );
      if (!deployment || names.has('DATABASE_URL') || names.has(bearerName)) {
        errors.push(`workflow-control disabled ${suffix.slice(1)} must not reference secret keys`);
      }
    }
    const emptyModeDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'authority-empty-mode',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          'authority.enabled=true',
          '--set-string',
          'authority.mode=',
        ],
        'workflow-control authority empty mode render',
      ),
      'workflow-control authority empty mode render',
    );
    const emptyAuthority = findUniqueDeploymentBySuffix(emptyModeDocs, '-authority');
    if (emptyAuthority.error)
      errors.push(`workflow-control empty authority mode: ${emptyAuthority.error}`);
    const emptyModeEnv = new Set(
      (emptyAuthority.deployment?.spec?.template?.spec?.containers ?? [])
        .flatMap((container) => container.env ?? [])
        .map((entry) => entry.name),
    );
    if (
      emptyModeEnv.has('DATABASE_URL') ||
      emptyModeEnv.has('WORKFLOW_CONTROL_AUTHORITY_BEARER_TOKEN_SHA256')
    ) {
      errors.push('workflow-control empty authority mode must not reference secret keys');
    }
    const activeDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'authority-active-secrets',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          'authority.enabled=true',
          '--set',
          'budgetAuthority.enabled=true',
        ],
        'workflow-control active authority secret render',
      ),
      'workflow-control active authority secret render',
    );
    for (const [suffix, bearerName] of [
      ['-authority', 'WORKFLOW_CONTROL_AUTHORITY_BEARER_TOKEN_SHA256'],
      ['-budget', 'WORKFLOW_CONTROL_BUDGET_AUTHORITY_BEARER_TOKEN_SHA256'],
    ]) {
      const deployment = activeDocs
        .filter((doc) => doc.kind === 'Deployment')
        .find((doc) => String(doc.metadata?.name ?? '').endsWith(suffix));
      const names = new Set(
        (deployment?.spec?.template?.spec?.containers ?? [])
          .flatMap((container) => container.env ?? [])
          .map((entry) => entry.name),
      );
      if (!names.has('DATABASE_URL') || !names.has(bearerName)) {
        errors.push(`workflow-control active ${suffix.slice(1)} must retain required secret refs`);
      }
    }
  }
  const jobs = docs.filter((doc) => doc.kind === 'Job');
  if (chartDir === 'notification-delivery') {
    const deployment = docs.find((doc) => doc.kind === 'Deployment');
    const env = new Map(
      (deployment?.spec?.template?.spec?.containers ?? [])
        .flatMap((container) => container.env ?? [])
        .map((entry) => [entry.name, entry.value]),
    );
    if (
      env.has('NOTIFICATION_MIGRATE_ONLY') ||
      env.has('NOTIFICATION_SKIP_MIGRATIONS') ||
      env.get('MIGRATION_SOURCE') !== '/migrations'
    ) {
      errors.push('notification-delivery must keep the approved automatic startup migration path');
    }
    if (jobs.length !== 0) {
      errors.push('notification-delivery must not render the removed migration hook Job');
    }
    const vendorDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'notification-vendor',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          'runtime.workerVendorScope=vendor-demo',
        ],
        'notification-delivery vendor egress render',
      ),
      'notification-delivery vendor egress render',
    );
    const policy = vendorDocs.find((doc) => doc.kind === 'NetworkPolicy');
    const rules = policy?.spec?.egress ?? [];
    const databaseRule = rules.find((rule) =>
      (rule.ports ?? []).some((port) => port.port === 5432),
    );
    const vendorRule = rules.find((rule) => (rule.ports ?? []).some((port) => port.port === 443));
    if (
      !databaseRule ||
      (databaseRule.ports ?? []).some((port) => port.port !== 5432) ||
      !vendorRule ||
      !Array.isArray(vendorRule.to) ||
      vendorRule.to.length === 0 ||
      (vendorRule.ports ?? []).length !== 1 ||
      vendorRule.ports[0].port !== 443 ||
      vendorRule.ports[0].protocol !== 'TCP'
    ) {
      errors.push(
        'notification-delivery must render separate database and vendor TCP 443 egress rules',
      );
    }
    const metadataDocs = parseDocuments(
      helmOrFail(
        [
          'template',
          'notification-metadata',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          'serviceAccount.annotations.role=notification',
          '--set',
          'podAnnotations.trace=enabled',
          '--set',
          'podLabels.team=delivery',
        ],
        'notification-delivery pod metadata render',
      ),
      'notification-delivery pod metadata render',
    );
    const account = metadataDocs.find((doc) => doc.kind === 'ServiceAccount');
    const podTemplate = metadataDocs.find((doc) => doc.kind === 'Deployment')?.spec?.template;
    if (
      account?.metadata?.annotations?.role !== 'notification' ||
      podTemplate?.metadata?.annotations?.trace !== 'enabled' ||
      podTemplate?.metadata?.labels?.team !== 'delivery'
    ) {
      errors.push('notification-delivery dropped declared ServiceAccount or pod metadata');
    }
  }
  if (['governance-control', 'organization-graph', 'notification-delivery'].includes(chartDir)) {
    const managed = {
      'app.kubernetes.io/name': `renamed-${chartDir}`,
      'app.kubernetes.io/instance': 'labels-conflict',
      'app.kubernetes.io/component':
        chartDir === 'notification-delivery' ? 'server-worker' : 'server',
    };
    for (const mixed of [true, false]) {
      const podLabels = mixed
        ? {
            ...Object.fromEntries(Object.keys(managed).map((key) => [key, 'user-override'])),
            team: 'delivery',
          }
        : Object.fromEntries(Object.keys(managed).map((key) => [key, 'user-override']));
      const labelDocs = parseDocuments(
        helmOrFail(
          [
            'template',
            'labels-conflict',
            chartRel,
            '--namespace',
            'openslack-qualification',
            '--set',
            `nameOverride=renamed-${chartDir}`,
            '--set-json',
            `podLabels=${JSON.stringify(podLabels)}`,
          ],
          `${chartDir} podLabels conflict render`,
        ),
        `${chartDir} podLabels conflict render`,
      );
      const deployment = labelDocs.find((doc) => doc.kind === 'Deployment');
      const templateLabels = deployment?.spec?.template?.metadata?.labels ?? {};
      const selectorLabels = deployment?.spec?.selector?.matchLabels ?? {};
      for (const [key, value] of Object.entries(managed)) {
        if (templateLabels[key] !== value || selectorLabels[key] !== value) {
          errors.push(`${chartDir} podLabels overrode managed label ${key}`);
        }
      }
      if (mixed ? templateLabels.team !== 'delivery' : Object.hasOwn(templateLabels, 'team')) {
        errors.push(`${chartDir} podLabels did not preserve only non-managed labels`);
      }
    }
  }
  if (
    [
      'governance-control',
      'mcp-http',
      'notification-delivery',
      'organization-graph',
      'workflow-control',
      'workflow-runner',
    ].includes(chartDir)
  ) {
    const hasServiceMonitor = [
      'governance-control',
      'notification-delivery',
      'organization-graph',
      'workflow-control',
    ].includes(chartDir);
    for (const scalarCase of [
      { release: 'true', namespace: 'true', name: '123', fullname: 'on' },
      { release: 'on', namespace: 'no', name: 'on', fullname: '123' },
    ]) {
      const scalarArgs = [
        'template',
        scalarCase.release,
        chartRel,
        '--namespace',
        scalarCase.namespace,
        '--set-string',
        `nameOverride=${scalarCase.name}`,
        '--set-string',
        `fullnameOverride=${scalarCase.fullname}`,
      ];
      if (hasServiceMonitor) scalarArgs.push('--set', 'serviceMonitor.enabled=true');
      const raw = helmOrFail(scalarArgs, `${chartDir} YAML scalar quoting render`);
      const scalarDocs = parseDocuments(raw, `${chartDir} YAML scalar quoting render`);
      let sawLabels = false;
      for (const problem of scalarStringErrors(scalarDocs)) {
        errors.push(`${chartDir} non-string Kubernetes scalar: ${problem}`);
      }
      for (const doc of scalarDocs) {
        const renderedName = doc.metadata?.name;
        if (typeof renderedName === 'string' && !raw.includes(`name: "${renderedName}"`)) {
          errors.push(`${chartDir} metadata.name must be explicitly quoted YAML: ${renderedName}`);
        }
        const serviceName = doc.kind === 'StatefulSet' ? doc.spec?.serviceName : undefined;
        if (typeof serviceName === 'string' && !raw.includes(`serviceName: "${serviceName}"`)) {
          errors.push(`${chartDir} StatefulSet serviceName must be explicitly quoted YAML`);
        }
        const labels = doc.metadata?.labels;
        if (!labels || !Object.hasOwn(labels, 'app.kubernetes.io/name')) continue;
        sawLabels = true;
        if (
          typeof labels['app.kubernetes.io/name'] !== 'string' ||
          labels['app.kubernetes.io/name'] !== scalarCase.name ||
          typeof labels['app.kubernetes.io/instance'] !== 'string' ||
          labels['app.kubernetes.io/instance'] !== scalarCase.release
        ) {
          errors.push(`${chartDir} rendered a non-string selector label for ${scalarCase.release}`);
        }
      }
      if (!sawLabels) errors.push(`${chartDir} scalar quoting render produced no labels`);
      if (hasServiceMonitor) {
        const monitor = scalarDocs.find((doc) => doc.kind === 'ServiceMonitor');
        const names = monitor?.spec?.namespaceSelector?.matchNames;
        if (
          !Array.isArray(names) ||
          names.length !== 1 ||
          typeof names[0] !== 'string' ||
          names[0] !== scalarCase.namespace
        ) {
          errors.push(`${chartDir} ServiceMonitor matchNames must be a quoted string`);
        }
      }
      if (
        !raw.includes(`app.kubernetes.io/instance: "${scalarCase.release}"`) ||
        !raw.includes(`app.kubernetes.io/name: "${scalarCase.name}"`)
      ) {
        errors.push(`${chartDir} selector labels must be explicitly quoted YAML strings`);
      }
    }
  }
  if (chartDir === 'organization-graph') {
    const deployment = docs.find((doc) => doc.kind === 'Deployment');
    const checksum = deployment?.spec?.template?.metadata?.annotations?.['checksum/config'];
    const changed = parseDocuments(
      helmOrFail(
        [
          'template',
          'qualification',
          chartRel,
          '--namespace',
          'openslack-qualification',
          '--set',
          `runtime.serviceBuildSha=${'b'.repeat(64)}`,
        ],
        'organization-graph changed ConfigMap render',
      ),
      'organization-graph changed ConfigMap render',
    );
    const changedChecksum = changed.find((doc) => doc.kind === 'Deployment')?.spec?.template
      ?.metadata?.annotations?.['checksum/config'];
    if (typeof checksum !== 'string' || checksum.length !== 64 || checksum === changedChecksum) {
      errors.push(
        'organization-graph ConfigMap changes must roll the Deployment through checksum/config',
      );
    }
    if ((deployment?.spec?.template?.spec?.terminationGracePeriodSeconds ?? 0) < 35) {
      errors.push(
        'organization-graph terminationGracePeriodSeconds must exceed the 30s shutdown deadline',
      );
    }
    for (const annotations of [
      { 'checksum/config': 'spoofed' },
      { 'checksum/config': 'spoofed', 'example.test/trace': 'enabled' },
    ]) {
      const annotationDocs = parseDocuments(
        helmOrFail(
          [
            'template',
            'organization-annotations',
            chartRel,
            '--namespace',
            'openslack-qualification',
            '--set-json',
            `podAnnotations=${JSON.stringify(annotations)}`,
          ],
          'organization-graph pod annotations render',
        ),
        'organization-graph pod annotations render',
      );
      const rendered = annotationDocs.find((doc) => doc.kind === 'Deployment')?.spec?.template
        ?.metadata?.annotations;
      if (
        typeof rendered?.['checksum/config'] !== 'string' ||
        rendered['checksum/config'] === 'spoofed' ||
        (annotations['example.test/trace'] !== undefined &&
          rendered?.['example.test/trace'] !== 'enabled') ||
        Object.hasOwn(rendered ?? {}, '{}')
      ) {
        errors.push('organization-graph pod annotations must omit managed checksum safely');
      }
    }
  }
  if (
    chartDir !== 'notification-delivery' &&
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
  if (values?.budgetAuthority?.enabled === false)
    optInArgs.push('--set', 'budgetAuthority.enabled=true');
  const checkMonitoringJobLabel = ['governance-control', 'organization-graph'].includes(chartDir);
  if (checkMonitoringJobLabel) optInArgs.push('--set', `nameOverride=renamed-${chartDir}`);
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
    if (checkMonitoringJobLabel) {
      const service = optionalDocs.find((doc) => doc.kind === 'Service');
      const monitor = optionalDocs.find((doc) => doc.kind === 'ServiceMonitor');
      const rule = optionalDocs.find((doc) => doc.kind === 'PrometheusRule');
      const jobLabel = monitor?.spec?.jobLabel;
      const expectedJob = service?.metadata?.labels?.[jobLabel];
      const expressions = (rule?.spec?.groups ?? []).flatMap((group) =>
        (group.rules ?? []).map((entry) => String(entry.expr ?? '')),
      );
      if (
        typeof expectedJob !== 'string' ||
        expectedJob !== `renamed-${chartDir}` ||
        expressions.length === 0 ||
        expressions.some((expr) => !expr.includes(`job="${expectedJob}"`))
      ) {
        errors.push(
          `${chartDir} PrometheusRule job labels must follow ServiceMonitor nameOverride`,
        );
      }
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
