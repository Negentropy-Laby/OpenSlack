/** Pure manifest checks used by verify.mjs and exercised independently in tests. */

export function findUniqueDeploymentBySuffix(documents, suffix) {
  const matches = documents.filter(
    (doc) => doc?.kind === 'Deployment' && String(doc.metadata?.name ?? '').endsWith(suffix),
  );
  if (matches.length !== 1) {
    return {
      deployment: undefined,
      error: `expected exactly one Deployment ending ${suffix}, found ${matches.length}`,
    };
  }
  return { deployment: matches[0] };
}

export function dnsOnlyEgressErrors(policy) {
  const egress = policy?.spec?.egress;
  if (!Array.isArray(egress) || egress.length !== 1) {
    return ['expected exactly one explicit DNS egress rule'];
  }
  const rule = egress[0];
  if (!Array.isArray(rule?.to) || rule.to.length === 0) {
    return ['DNS egress rule must name explicit peers'];
  }
  if (!Array.isArray(rule.ports) || rule.ports.length === 0) {
    // Omitting ports allows every port, not just DNS.
    return ['DNS egress rule must name explicit ports (missing ports allows all ports)'];
  }
  if (rule.ports.some((port) => port?.port !== 53)) {
    return ['DNS egress rule contains a non-DNS port'];
  }
  return [];
}

const STRING_FIELDS = new Set([
  'name',
  'serviceName',
  'serviceAccountName',
  'namespace',
  'jobLabel',
]);
const STRING_MAPS = new Set(['labels', 'annotations', 'matchLabels']);

/** Kubernetes object names and metadata maps have string values, never YAML booleans. */
export function scalarStringErrors(value, path = 'manifest') {
  const errors = [];
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      errors.push(...scalarStringErrors(entry, `${path}[${index}]`));
    });
    return errors;
  }
  if (!value || typeof value !== 'object') return errors;
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (STRING_FIELDS.has(key) && child !== undefined && typeof child !== 'string') {
      errors.push(`${childPath} must be a string`);
    }
    if (key === 'matchNames' && Array.isArray(child) && child.some((x) => typeof x !== 'string')) {
      errors.push(`${childPath} entries must be strings`);
    }
    if (
      (STRING_MAPS.has(key) ||
        (key === 'selector' &&
          child &&
          typeof child === 'object' &&
          Object.values(child).every((entry) => typeof entry !== 'object'))) &&
      child &&
      typeof child === 'object' &&
      !Array.isArray(child)
    ) {
      for (const [mapKey, mapValue] of Object.entries(child)) {
        if (typeof mapValue !== 'string') {
          errors.push(`${childPath}.${mapKey} must be a string`);
        }
      }
    }
    errors.push(...scalarStringErrors(child, childPath));
  }
  return errors;
}
