export function findUniqueDeploymentBySuffix(
  documents: readonly Record<string, any>[],
  suffix: string,
): { readonly deployment?: Record<string, any>; readonly error?: string };
export function dnsOnlyEgressErrors(policy: unknown): string[];
export function scalarStringErrors(value: unknown, path?: string): string[];
