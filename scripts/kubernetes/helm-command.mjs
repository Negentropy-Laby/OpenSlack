export const PINNED_HELM_IMAGE =
  'alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895';

/**
 * Static chart verification uses the digest-pinned image unless the operator
 * explicitly opts into a host/custom Helm executable with HELM_BIN. A Helm
 * binary that merely happens to be on PATH never changes the verification
 * toolchain.
 */
export function selectHelmInvocation(args, options) {
  const helmBin = options.helmBin;
  if (typeof helmBin === 'string' && helmBin.length > 0) {
    return { command: helmBin, args: [...args], pinned: false };
  }
  return {
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      `${options.repoRoot}:/repo:ro`,
      '-w',
      '/repo',
      PINNED_HELM_IMAGE,
      ...args,
    ],
    pinned: true,
  };
}
