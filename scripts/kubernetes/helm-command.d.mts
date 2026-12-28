export const PINNED_HELM_IMAGE: string;

export interface HelmInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly pinned: boolean;
}

export function selectHelmInvocation(
  args: readonly string[],
  options: { readonly repoRoot: string; readonly helmBin?: string },
): HelmInvocation;
