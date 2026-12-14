import type { VideoState } from '../../types';

export interface SkippedMusicInfo {
  videoId: string | null;
  title: string;
  channelId: string | null;
  channelName: string | null;
  channelUrl: string | null;
}
let current: SkippedMusicInfo | null = null;
export function setSkippedMusic(info: SkippedMusicInfo | null): void { current = info; }
export function getSkippedMusic(): SkippedMusicInfo | null { return current; }

export function skippedMusicFrom(state: VideoState): SkippedMusicInfo {
  return {
    videoId: state.videoId,
    title: state.title || '',
    channelId: state.channelId || null,
    channelName: state.channelName || null,
    channelUrl: state.channelUrl || null
  };
}
