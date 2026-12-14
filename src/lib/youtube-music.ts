import type { ExtensionSettings, Platform } from '../types';
import { isChannelInList } from './youtube-utils';

interface MusicSkipSource {
  platform: Platform | string;
  ytCategory?: string | null;
  channelId?: string | null;
  channelUrl?: string | null;
}

export function isYoutubeMusicSignal(platform: Platform | string, ytCategory: string | null | undefined): boolean {
  return platform === 'youtube' && ytCategory === 'music';
}

export function musicTrackingAllowed(settings: ExtensionSettings): boolean {
  return settings.trackYoutubeMusic === true;
}

export function shouldSkipYoutubeMusic(source: MusicSkipSource, settings: ExtensionSettings): boolean {
  if (!isYoutubeMusicSignal(source.platform, source.ytCategory) || musicTrackingAllowed(settings)) return false;
  // allowed channels count music too
  return !source.channelId || !isChannelInList(settings.whitelistedChannels ?? [], source.channelId, source.channelUrl);
}
