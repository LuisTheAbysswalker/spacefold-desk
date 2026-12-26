import { IPC_CHANNELS } from '../../shared/ipc-channels';
import type { GitHubLinkDetailResult, GitHubLinkPreviewResult } from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

export function registerGitHubIpc(container: MainServiceContainer): void {
  handleTrustedIpc(
    IPC_CHANNELS.GITHUB_RESOLVE_LINK,
    async (_ev, rawInput: unknown): Promise<GitHubLinkPreviewResult> => {
      return container.githubLinkService.resolvePreview(rawInput);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.GITHUB_GET_LINK_DETAIL,
    async (_ev, rawInput: unknown): Promise<GitHubLinkDetailResult> => {
      return container.githubLinkService.getDetail(rawInput);
    },
  );
}
