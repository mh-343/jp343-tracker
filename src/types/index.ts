import type { DifficultySeed } from '../lib/difficulty-seeds';

export type Platform = 'youtube' | 'netflix' | 'crunchyroll' | 'primevideo' | 'disneyplus' | 'cijapanese' | 'nihongojikan' | 'spotify' | 'twitch' | 'asbplayer' | 'mpchc' | 'mokuro' | 'ttu' | 'gsm' | 'generic';

export type ActivityType = 'watching' | 'listening' | 'reading' | 'speaking' | 'other';

export interface DailyGoals {
  v: 1;
  byActivity: Partial<Record<ActivityType, number>>;
  activeMinutes: number | null;
}
export const EMPTY_DAILY_GOALS: DailyGoals = { v: 1, byActivity: {}, activeMinutes: null };

// Server wire form (snake_case)
export interface DailyGoalsWire {
  v: 1;
  by_activity: Partial<Record<ActivityType, number>>;
  active_minutes: number | null;
}

export type AttentionMode = 'active' | 'passive';
export type AttentionPreference = 'auto' | AttentionMode;
export type AttentionSample = 'focus' | 'visible' | 'hidden';

export interface AttentionCounters {
  focusMs: number;
  visibleMs: number;
  hiddenMs: number;
}

export interface AttentionHold {
  since: number;
  visibleMs: number;
  hiddenMs: number;
}

export const PASSIVE_CAPABLE_ACTIVITIES: ReadonlyArray<ActivityType> = ['watching', 'listening', 'other'];

export function activityAllowsPassive(activityType: ActivityType | undefined): boolean {
  if (activityType === undefined) return true;
  return PASSIVE_CAPABLE_ACTIVITIES.includes(activityType);
}

export type SpotifyContentType = 'music' | 'podcast' | 'audiobook';

export type ColorTheme = 'magenta' | 'matcha' | 'ocean';

export const COLOR_THEMES: Record<ColorTheme, { label: string; swatch: string }> = {
  magenta: { label: 'Magenta', swatch: '#e91e8b' },
  matcha:  { label: 'Matcha',  swatch: '#4caf50' },
  ocean:   { label: 'Ocean',   swatch: '#2196f3' }
};

export const PLATFORM_ACTIVITY_TYPE: Record<Platform, ActivityType> = {
  youtube: 'watching',
  netflix: 'watching',
  crunchyroll: 'watching',
  primevideo: 'watching',
  disneyplus: 'watching',
  cijapanese: 'watching',
  nihongojikan: 'watching',
  spotify: 'listening',
  twitch: 'watching',
  asbplayer: 'watching',
  mpchc: 'watching',
  mokuro: 'reading',
  ttu: 'reading',
  gsm: 'reading',
  generic: 'watching',
};

export type LangSignalSource = 'script' | 'declared';

export type AsrState = 'ja' | 'other' | 'no_asr_track';
export type SensorEstimateState = 'ok' | 'music_title' | 'low_speech' | 'no_transcript';
export type TrackingMode = 'jp_only' | 'all';
export const SENSOR_VERSION = 1;
// server rejects entries over 24h
export const MAX_ENTRY_MIN = 1440;

export interface VideoState {
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  title: string;
  url: string;
  platform: Platform;
  isAd: boolean;
  thumbnailUrl: string | null;
  videoId: string | null;
  channelId: string | null;
  channelName: string | null;
  channelUrl: string | null;
  originalTitle?: string | null;
  audioLanguage?: string | null;
  description?: string | null;
  asrState?: AsrState | null;
  ytCategory?: 'music' | 'other' | null;
  isLive?: boolean | null;
  estimateState?: SensorEstimateState | null;
  speechRatio?: number | null;
  contentType?: SpotifyContentType;
}

export type TrackingOwner = `account:${number}` | `anonymous:${string}` | 'legacy';

export interface TrackingSession {
  trackingOwner?: TrackingOwner;
  splitAt?: number;
  id: string;
  platform: Platform;
  title: string;
  url: string;
  videoId: string | null;
  tabId: number | null;
  startTime: number;
  accumulatedMs: number;
  customSiteHost?: string;
  customSiteGrantHost?: string;
  customSiteFrameId?: number;
  lastUpdate: number;
  isActive: boolean;
  isPaused: boolean;
  thumbnailUrl: string | null;
  titleManuallyEdited?: boolean;
  channelId: string | null;
  channelName: string | null;
  channelUrl: string | null;
  audioLanguage?: string | null;
  originalTitle?: string | null;
  asrState?: AsrState | null;
  ytCategory?: 'music' | 'other' | null;
  isLive?: boolean | null;
  videoDurationSec?: number | null;
  estimateState?: SensorEstimateState | null;
  speechRatio?: number | null;
  trackingMode?: TrackingMode;
  langSignal?: 'ja';
  langSignalSrc?: LangSignalSource;
  activityType?: ActivityType;
  attention?: AttentionMode;
  attentionOverride?: AttentionMode;
  attnCounters?: AttentionCounters;
  attnHold?: AttentionHold;
  attnLast?: AttentionSample;
  previousIds?: string[];
}

export interface PendingEntry {
  trackingOwner?: TrackingOwner;
  syncState?: import('../lib/sync-policy').EntrySyncState;
  id: string;
  date: string;
  duration_min: number;
  project: string;
  project_id: string;
  platform: Platform;
  source: 'extension';
  url: string;
  thumbnail: string | null;
  synced: boolean;
  syncedAt: string | null;
  syncAttempts: number;
  lastSyncError: string | null;
  serverEntryId: number | null;
  channelId: string | null;
  channelName: string | null;
  channelUrl: string | null;
  activityType?: ActivityType;
  mergeResync?: boolean;
  mergedSessionIds?: string[];
  chars?: number;
  readingCurrentPage?: number;
  readingCompleted?: boolean;
  readingUnit?: 'char';
  readingOffset?: number;
  readingTotal?: number;
  seriesUuid?: string;
  seriesTitle?: string;
  volumeTitle?: string;
  langSignal?: 'ja';
  langSignalSrc?: LangSignalSource;
  asrState?: AsrState;
  ytCategory?: 'music' | 'other';
  isLive?: boolean;
  videoDurationSec?: number;
  estimateState?: SensorEstimateState;
  speechRatio?: number;
  trackingMode?: TrackingMode;
  sensorVersion?: number;
  isPassive?: boolean;
  attnFocusSec?: number;
  attnVisibleSec?: number;
  attnHiddenSec?: number;
  attentionChoice?: AttentionMode;
}

export interface DeletedEntrySnapshot {
  deletedAt: number;
  entry: PendingEntry;
  userId?: number | null;
}

export type SavePendingResult = 'saved' | 'merged' | 'duplicate' | 'error' | 'skipped';

export interface AuthSnapshot {
  ownerUserId: number | null;
  epoch: number;
  token: string | null;
}

export interface JP343UserState {
  isLoggedIn: boolean;
  userId: number | null;
  nonce: string | null;
  ajaxUrl: string | null;
  extApiToken: string | null;
  avatarUrlSmall: string | null;
}

export type AuthTransition = 'website-signal' | 'authoritative' | 'explicit-logout';

export interface OwnedServerCache<T> {
  schemaVersion: 1;
  ownerUserId: number;
  cachedAt: number;
  value: T;
}

export interface ServerDeleteRecord {
  schemaVersion: 1;
  intentId: string;
  ownerUserId: number;
  serverEntryId: string;
  createdAt: number;
  confirmedAt: number | null;
  appliedAt: number | null;
  snapshot: PendingEntry;
}

export type ServerDeleteRecordMap = Record<string, ServerDeleteRecord>;

export interface ExtensionStorage {
  jp343_extension_pending: PendingEntry[];
  jp343_extension_session: TrackingSession | null;
  jp343_extension_user: JP343UserState | null;
  jp343_extension_settings: ExtensionSettings;
  jp343_settings_queue?: SettingsQueue | null;
  jp343_extension_stats: ExtensionStats;
  jp343_cached_server_stats?: Record<string, unknown>;
}

export interface ExtensionSettings {
  enabled: boolean;
  autoSync: boolean;
  mergeSameDaySessions: boolean;
  minDurationMinutes: number;
  enabledPlatforms: Platform[];
  disabledPlatforms: Platform[];
  blockedChannels: BlockedChannel[];
  spotifyContentTypes: SpotifyContentType[];
  dailyGoalMinutes: number;
  dayStartHour: number;
  hideNonJapanese: boolean;
  trackJapaneseOnly: boolean;
  trackYoutubeMusic?: boolean;
  whitelistedChannels: WhitelistedChannel[];
  useOriginalTitles: boolean;
  diagnosticsEnabled: boolean;
  backgroundEnabled: boolean;
  backgroundOpacity: number;
  colorTheme: ColorTheme;
  targetStartTimes: (string | null)[];
  stretchGoalsEnabled: boolean;
  streakRiskNotification: boolean;
  showDifficultyLevels?: boolean;
  difficultyLocalOnly?: boolean;
  difficultyVotingEnabled?: boolean;
  difficultyContribEnabled?: boolean;
  showAttentionUi?: boolean;
  attentionPreference?: AttentionPreference;
  // server rule; default true, a pull overrides it
  attentionVisibleActive?: boolean;
  attentionVisibleActiveMigrated?: boolean;
  dailyGoals?: DailyGoals;
  dailyGoalsTouched?: boolean;
  platformDefaultsMigrated?: boolean;
}

export interface BlockedChannel {
  channelId: string;
  channelName: string;
  channelUrl: string | null;
  blockedAt: string;
}

export interface WhitelistedChannel {
  channelId: string;
  channelName: string;
  channelUrl: string | null;
  whitelistedAt: string;
}

export interface ChannelOp {
  opId: string;
  action: 'block' | 'unblock' | 'whitelist' | 'unwhitelist';
  channelId: string;
  channelName: string;
  channelUrl: string | null;
  timestamp: string;
}

export interface ChannelSyncState {
  initialized: boolean;
  ownerUserId?: number | null;
  serverVersion: number;
  serverSnapshot: {
    blocked: BlockedChannel[];
    whitelisted: WhitelistedChannel[];
  };
  pendingOps: ChannelOp[];
  lastPullAt: string | null;
}

export interface ChannelOpsResponse {
  success: boolean;
  data?: {
    conflict?: boolean;
    version?: number;
    blocked?: BlockedChannel[];
    whitelisted?: WhitelistedChannel[];
    message?: string;
    code?: string;
  };
}

export const SYNCED_SETTINGS = [
  'dailyGoalMinutes', 'dayStartHour', 'colorTheme', 'dailyGoals', 'targetStartTimes',
  'showAttentionUi', 'trackJapaneseOnly', 'hideNonJapanese', 'spotifyContentTypes'
] as const satisfies readonly (keyof ExtensionSettings)[];

export type SyncedSetting = typeof SYNCED_SETTINGS[number];
export type SettingsQueue = Partial<Record<SyncedSetting, { revision: string; firstContact?: boolean }>>;

export interface SettingsPushResponse {
  success: boolean;
  data?: {
    refresh?: boolean;
    message?: string;
    code?: string;
  };
}

export interface SettingsPullResponse {
  success: boolean;
  data?: {
    changed?: boolean;
    unset_settings?: string[];
    blocked_channels?: BlockedChannel[] | null;
    whitelisted_channels?: WhitelistedChannel[] | null;
    spotify_content_types?: string[] | null;
    updated_at?: string | null;
    color_theme?: string;
    hub_background_enabled?: boolean;
    hide_non_japanese?: boolean;
    track_japanese_only?: boolean;
    attention_ui_enabled?: boolean;
    attention_visible_active?: boolean;
    daily_goal?: number;
    day_boundary_hour?: number;
    daily_goals?: DailyGoalsWire | null;
    target_start_times?: (string | null)[] | null;
    message?: string;
    code?: string;
  };
}

export type ExtensionMessage =
  | { type: 'GET_TRACKING_SCOPE' }
  | { type: 'REVIEW_TRACKING'; revision: string; ids?: string[]; backup?: boolean; action?: 'keep' | 'preferences' }
  | { type: 'VIDEO_PLAY'; platform: Platform; state: VideoState; tabId?: number; playStartedAt?: number }
  | { type: 'VIDEO_PAUSE'; platform: Platform; sessionId?: string }
  | { type: 'VIDEO_ENDED'; platform: Platform; state?: VideoState; sessionId?: string; videoId?: string }
  | { type: 'AD_START'; platform: Platform }
  | { type: 'AD_END'; platform: Platform }
  | { type: 'VIDEO_STATE_UPDATE'; platform: Platform; state: VideoState }
  | { type: 'TIME_DELTA'; platform: Platform; deltaMs: number; sessionId: string; attention?: AttentionSample | AttentionMode }
  | { type: 'USER_INPUT' }
  | { type: 'JP343_SITE_LOADED'; userState: JP343UserState; displayName?: string }
  | { type: 'JP343_GET_USER_STATE' }
  | { type: 'GET_CURRENT_SESSION' }
  | { type: 'GET_PENDING_ENTRIES' }
  | { type: 'DELETE_PENDING_ENTRY'; entryId: string; entrySnapshot?: PendingEntry }
  | { type: 'DELETE_SERVER_ENTRY'; serverEntryId: number; entrySnapshot: PendingEntry }
  | { type: 'COMMIT_EXTENSION_AUTH_STATE'; expected?: AuthSnapshot; transition: AuthTransition; userState?: JP343UserState | null; displayName?: string }
  | { type: 'GET_DELETED_ENTRIES' }
  | { type: 'RESTORE_DELETED_ENTRY'; entryId: string }
  | { type: 'PURGE_DELETED_ENTRY'; entryId: string }
  | { type: 'CLEAR_SYNCED_ENTRIES' }
  | { type: 'STOP_SESSION' }
  | { type: 'PAUSE_SESSION' }
  | { type: 'RESUME_SESSION' }
  | { type: 'GET_SETTINGS' }
  | { type: 'SET_ENABLED'; enabled: boolean }
  | { type: 'UPDATE_SETTINGS'; settings: Partial<ExtensionSettings>; trackingRevision: string }
  | { type: 'BLOCK_CHANNEL'; channel: BlockedChannel }
  | { type: 'UNBLOCK_CHANNEL'; channelId: string }
  | { type: 'WHITELIST_CHANNEL'; channel: WhitelistedChannel }
  | { type: 'UNWHITELIST_CHANNEL'; channelId: string }
  | { type: 'GET_CURRENT_CHANNEL' }
  | { type: 'UPDATE_SESSION_TITLE'; title: string }
  | { type: 'SET_SESSION_ATTENTION'; attention: AttentionPreference }
  | { type: 'RETAG_ENTRY'; entryId?: string; serverEntryId?: number | string; isPassive: boolean }
  | { type: 'BULK_RETAG_UNTAGGED'; isPassive: boolean }
  | { type: 'UPDATE_PENDING_ENTRY_TITLE'; entryId: string; title: string }
  | { type: 'MANUAL_TRACK_START'; title: string; url: string; tabId: number; activityType: ActivityType }
  | { type: 'GET_ACTIVE_TAB_INFO' }
  | { type: 'GET_STATS' }
  | { type: 'RESET_STATS' }
  | { type: 'SYNC_ENTRIES_DIRECT' }
  | { type: 'RETRY_PENDING_SYNC'; entryIds?: string[] }
  | { type: 'GET_SYNC_STATUS' }
  | { type: 'REMOVE_BLOCKED_SYNC_ENTRY'; entryId: string }
  | { type: 'IMPORT_PENDING_BACKUP'; entries: PendingEntry[]; stats: ExtensionStats; settings?: ExtensionSettings }
  | { type: 'OPEN_DASHBOARD' }
  | { type: 'DIAGNOSTIC_EVENT'; code: string; platform?: Platform }
  | { type: 'GET_DIAGNOSTICS' }
  | { type: 'REFETCH_AVATAR' }
  | { type: 'PULL_CHANNELS' }
  | { type: 'GET_MPCHC_STATUS' }
  | { type: 'SET_MPCHC_ENABLED'; enabled: boolean }
  | { type: 'MPCHC_PROBE' }
  | { type: 'GET_GSM_STATUS' }
  | { type: 'SET_GSM_ENABLED'; enabled: boolean }
  | { type: 'GSM_SYNC_NOW' }
  | { type: 'GSM_IMPORT_PREVIEW' }
  | { type: 'GSM_IMPORT_START'; games: string[] }
  | { type: 'GET_GSM_IMPORT_STATUS' }
  | { type: 'GET_ANKI_STATE' }
  | { type: 'SET_ANKI_ENABLED'; enabled: boolean; scope: AnkiScope }
  | { type: 'ANKI_SYNC_NOW' }
  | { type: 'GET_ANKI_DECKS' }
  | { type: 'SET_ANKI_DECKS'; decks: string[]; scope: AnkiScope; confirmed: true; rename?: boolean }
  | { type: 'ANKI_LINK'; scope: AnkiScope }
  | { type: 'ANKI_IMPORT'; ankiState: AnkiState; scope: AnkiScope }
  | { type: 'ANKI_RESET'; scope: AnkiScope; confirmed: true }
  | { type: 'READER_SNAPSHOT'; source: Platform; volumes: Record<string, ReaderVolumeSnapshot> }
  | { type: 'READER_SET_ENABLED'; source: Platform; enabled: boolean }
  | { type: 'READER_GET_STATE'; source: Platform }
  | { type: 'GET_DIFFICULTY_MAP' }
  | { type: 'SAVE_LOCAL_DIFFICULTY_BAND'; videoId: string; seed: DifficultySeed | null; source: string | null; methodVersion: string; channelKey: string | null; estimateState?: SensorEstimateState; speechRatio?: number | null }
  | { type: 'GET_VOTE_STATE'; channelId: string | null; channelName: string | null; channelUrl: string | null; videoId: string | null }
  | { type: 'SUBMIT_DIFFICULTY_VOTE'; channelId: string | null; channelName: string | null; channelUrl: string | null; videoId: string | null; choice: string; shownLevel: number; shownSource?: string; promptV?: number }
  | { type: 'CUSTOM_SITES_GET' }
  | { type: 'CUSTOM_SITE_ADD'; host: string }
  | { type: 'CUSTOM_SITE_REMOVE'; id: string }
  | { type: 'RENAME_CUSTOM_SITE_SERIES'; projectId: string; title: string; previousTitle?: string }
  | { type: 'CUSTOM_SITE_NAME_RESET'; projectId: string };

export interface DirectSyncResult {
  deferredUntil?: number;
  attempted: number;
  succeeded: number;
  failed: number;
  noAuth: boolean;
  nonceMissing: boolean;
}

export interface BatchEntryResult {
  success: boolean;
  session_id: string | null;
  entry_id: number | null;
  duplicate: boolean;
  error: string | null;
  error_code: string | null;
}

export interface BatchSyncResponse {
  results: BatchEntryResult[];
  synced: number;
  duplicates: number;
  failed: number;
}

export interface ActiveTabInfo {
  tabId: number;
  url: string;
  title: string;
  domain: string;
  isStreamingSite: boolean;
  disabledPlatform?: Platform | null;
}

export interface ExtensionStats {
  totalMinutes: number;
  dailyMinutes: Record<string, number>;
  lastActiveDate: string;
  currentStreak: number;
  hourlyMinutes?: Record<string, number>;
  readingDailyMinutes?: Record<string, number>;
  dailyActiveMinutes?: Record<string, number>;
  dailyPassiveMinutes?: Record<string, number>;
  dailyMinutesByActivity?: Record<string, Partial<Record<ActivityType, number>>>;
}

export const DEFAULT_STATS: ExtensionStats = {
  totalMinutes: 0,
  dailyMinutes: {},
  lastActiveDate: '',
  currentStreak: 0,
  hourlyMinutes: {},
  readingDailyMinutes: {}
};

export type AnkiStatus = 'idle' | 'connected' | 'unreachable' | 'permission_needed' | 'api_key_required' | 'error';

export interface AnkiDay {
  seconds: number;
  reviews: number;
  newCards: number;
  reviewPass: number;
  reviewTotal: number;
  maturePass: number;
  matureTotal: number;
  learn: number;
  review: number;
  relearn: number;
  cram: number;
  colMature?: number;   // snapshot days only
  colYoung?: number;
  colNew?: number;
}

export interface AnkiCollectionState {
  lastSyncId: number;
  backfillDone: boolean;
  days: Record<string, AnkiDay>;
  seenCardIds: number[];
  dirtyDays: string[];
  lastPushedAt: number | null;
  lastPushError?: string | null;
  lastPullAt?: number;
  fullPullVersion?: number;
  fullPullTriedAt?: number;
}

export interface AnkiScope {
  ownerUserId: number;
  epoch: number;
  revision: number;
  profile: string | null;
}

export interface AnkiInfo {
  scope: AnkiScope | null;
  known?: boolean;
  state?: AnkiState;
  paused?: boolean;
  conflict?: boolean;
  resetNeeded?: boolean;
  selectedCount?: number;
  decks?: string[];
}

export interface AnkiState {
  schemaVersion: number;
  enabled: boolean;
  selectedDecks: string[];
  status: AnkiStatus;
  lastSyncAt: number | null;
  activeCollection: string | null;
  collections: Record<string, AnkiCollectionState>;
  pendingServerReset?: boolean;
  missingDecks?: boolean;
}

export const ANKI_SCHEMA_VERSION = 2;

export const DEFAULT_ANKI_STATE: AnkiState = {
  schemaVersion: ANKI_SCHEMA_VERSION,
  enabled: false,
  selectedDecks: [],
  status: 'idle',
  lastSyncAt: null,
  activeCollection: null,
  collections: {}
};

export interface ReaderVolumeSnapshot {
  effectiveMin: number;
  chars: number;
  currentPage: number;
  seriesTitle: string | null;
  volumeTitle: string | null;
  seriesUuid: string | null;
  completed: boolean;
  deleted: boolean;
  // char position, ttsu only
  readingOffset?: number;
  readingTotal?: number;
  // old title ids of a ttsu book, oldest first
  legacyIds?: string[];
  // archived read passes, mokuro only
  restarts?: number;
}

export interface ReaderBaseline {
  completed?: boolean;
  lastEffectiveMin: number;
  lastChars: number;
  // highest chars credited; missing = lastChars
  maxChars?: number;
  restarts?: number;
  lastObservedAt: number;
}

export interface ReaderState {
  enabled: boolean;
  baselines: Record<string, ReaderBaseline>;
  lastSyncAt: number | null;
  totalMinutes: number;
  totalChars: number;
  // finished volume ids; drives send override
  completedVolumes: Record<string, boolean>;
  // pids with an unconfirmed completion push
  pendingCompletionPushes: string[];
  ownerId: number | null;
  // ttsu: old title id -> content id
  contentIds?: Record<string, string>;
  // ttsu: content id -> old id, until the server took it
  takeovers?: Record<string, string>;
  // one re-send of all completions per account
  completionBackfill?: { userId: number; pending: string[] } | null;
  completionBackfillDone?: number[];
}

export const DEFAULT_READER_STATE: ReaderState = {
  enabled: false,
  baselines: {},
  lastSyncAt: null,
  totalMinutes: 0,
  totalChars: 0,
  completedVolumes: {},
  pendingCompletionPushes: [],
  ownerId: null
};

export const DAILY_GOAL_MIN_MINUTES = 5;
export const DAILY_GOAL_MAX_MINUTES = 1440;

export const DEFAULT_SETTINGS: ExtensionSettings = {
  enabled: true,
  autoSync: true,
  mergeSameDaySessions: true,
  minDurationMinutes: 1,
  // toggle list; user choice: disabledPlatforms
  enabledPlatforms: ['youtube', 'netflix', 'crunchyroll', 'primevideo', 'disneyplus', 'cijapanese', 'nihongojikan', 'spotify', 'twitch', 'asbplayer'],
  disabledPlatforms: [],
  blockedChannels: [],
  spotifyContentTypes: ['podcast', 'audiobook'],
  dailyGoalMinutes: 60,
  dayStartHour: 0,
  hideNonJapanese: false,
  trackJapaneseOnly: true,
  trackYoutubeMusic: false,
  whitelistedChannels: [],
  useOriginalTitles: false,
  diagnosticsEnabled: true,
  backgroundEnabled: false,
  backgroundOpacity: 75,
  colorTheme: 'magenta' as ColorTheme,
  targetStartTimes: [null, null, null, null, null, null, null],
  stretchGoalsEnabled: true,
  streakRiskNotification: false,
  showDifficultyLevels: true,
  difficultyLocalOnly: false,
  difficultyVotingEnabled: true,
  difficultyContribEnabled: false,
  showAttentionUi: true,
  attentionPreference: 'auto',
  attentionVisibleActive: true,
  dailyGoals: EMPTY_DAILY_GOALS,
  dailyGoalsTouched: false
};

export const STORAGE_KEYS = {
  TRACKING_SCOPE: 'jp343_tracking_scope',
  TRACKING_ARCHIVE: 'jp343_tracking_archive',
  TRACKING_LEGACY: 'jp343_tracking_legacy',
  SYNC_QUEUE: 'jp343_extension_sync_queue',
  SECOND_COPY: 'jp343_second_copy',
  PENDING: 'jp343_extension_pending',
  PENDING_VOTES: 'jp343_extension_pending_votes',
  DELETED_ENTRIES: 'jp343_deleted_entries',
  SESSION: 'jp343_extension_session',
  USER: 'jp343_extension_user',
  SETTINGS: 'jp343_extension_settings',
  STATS: 'jp343_extension_stats',
  DISPLAY_NAME: 'jp343_extension_display_name',
  CACHED_SERVER_STATS: 'jp343_cached_server_stats',
  DIAGNOSTICS: 'jp343_extension_diagnostics',
  BACKGROUND_IMAGE: 'jp343_extension_bg_image',
  BG_IMAGE_REVISION: 'jp343_bg_image_revision',
  ACTIVITY_PREFS: 'jp343_extension_activity_prefs',
  MIGRATED_HUB_BG: 'jp343_migrated_hub_bg_to_server',
  TITLE_CACHE: 'jp343_yt_title_cache',
  AVATAR_DATA: 'jp343_avatar_data',
  AVATAR_USER_ID: 'jp343_avatar_user_id',
  CHANNEL_SYNC: 'jp343_channel_sync',
  COLLAPSED_CARDS: 'jp343_collapsed_cards',
  CACHED_SERVER_SESSIONS: 'jp343_cached_server_sessions',
  POPUP_HEIGHT: 'jp343_popup_height',
  RELOGIN_REQUIRED: 'jp343_relogin_required',
  STREAK_RISK_NOTIF_DATE: 'jp343_streak_risk_notif_date',
  MPCHC: 'jp343_extension_mpchc',
  GSM: 'jp343_extension_gsm',
  GSM_LOCAL: 'jp343_extension_gsm_local',
  GSM_OUTBOX: 'jp343_extension_gsm_outbox',
  GSM_IMPORT: 'jp343_extension_gsm_import',
  ANKI: 'jp343_extension_anki',
  MOKURO: 'jp343_extension_mokuro',
  TTU: 'jp343_extension_ttu',
  DIFFICULTY_HOTSET: 'jp343_difficulty_hotset',
  DIFFICULTY_VIDEOSET: 'jp343_difficulty_videoset',
  DIFFICULTY_LOCAL: 'jp343_difficulty_local',
  DIFFICULTY_VOTE_STATE: 'jp343_difficulty_vote_state',
  DIFFICULTY_VOTE_STATE_V2: 'jp343_difficulty_vote_state_v2',
  INSTALL_ID: 'jp343_install_id',
  DIFFICULTY_CONTRIB_QUEUE: 'jp343_difficulty_contrib_queue',
  SETTINGS_QUEUE: 'jp343_settings_queue',
  SETTINGS_PULL_ATTEMPT: 'jp343_settings_pull_attempt',
  CUSTOM_SITES: 'jp343_extension_custom_sites',
  SERVER_CACHE_EPOCH: 'jp343_server_cache_epoch',
  SERVER_DELETE_RECORDS: 'jp343_server_delete_records',
  LAST_USER_INPUT: 'jp343_last_user_input',
  ABSENCE_STATE: 'jp343_absence_state'
} as const;

export interface CustomSite {
  id: string;
  host: string;
  addedAt: number;
}

export interface CustomSiteName {
  localOnly?: boolean;
  title: string;
  host: string;
  originalLabel: string;
  updatedAt: number;
  revision: string;
  serverSynced: boolean;
  syncAttempts: number;
  lastAttemptAt: number | null;
  resetRequested?: boolean;
}

export interface CustomSitesState {
  version: number;
  sites: CustomSite[];
  names: Record<string, CustomSiteName>;
}

export const DEFAULT_CUSTOM_SITES_STATE: CustomSitesState = {
  version: 1,
  sites: [],
  names: {}
};

export interface CachedServerSession {
  id: number | string;
  title: string;
  platform: string;
  duration_min: number;
  date: string;
  project_id?: string;
  url?: string;
  thumbnail?: string;
  activityType?: string;
  isPassive?: boolean;
  passiveShare?: number;
}

export interface PlatformHealth {
  contentScriptLoaded: number;
  playerFound: number;
  playerMissing: number;
  metadataFound: number;
  metadataMissing: number;
  videoPlaySent: number;
  heartbeatResume: number;
  adStateRecovered: number;
  sessionDiscarded: number;
  unflushedCollected: number;
  unflushedFailed: number;
  pauseDebounced: number;
  sessionIdRetry: number;
}

export interface SyncHealth {
  lastSuccess: string | null;
  lastFailure: string | null;
  consecutiveFailures: number;
}

export interface DiagnosticError {
  code: string;
  timestamp: string;
  platform?: Platform;
}

export interface ExtensionDiagnostics {
  schemaVersion: 1;
  extensionVersion: string;
  lastBackgroundStartup: string | null;
  serviceWorkerRestarts: number;
  platformHealth: Partial<Record<Platform, PlatformHealth>>;
  syncHealth: SyncHealth;
  recentErrors: DiagnosticError[];
  lastReportSent: string | null;
}

export const DEFAULT_DIAGNOSTICS: ExtensionDiagnostics = {
  schemaVersion: 1,
  extensionVersion: '',
  lastBackgroundStartup: null,
  serviceWorkerRestarts: 0,
  platformHealth: {},
  syncHealth: {
    lastSuccess: null,
    lastFailure: null,
    consecutiveFailures: 0
  },
  recentErrors: [],
  lastReportSent: null
};

export const DEFAULT_PLATFORM_HEALTH: PlatformHealth = {
  contentScriptLoaded: 0,
  playerFound: 0,
  playerMissing: 0,
  metadataFound: 0,
  metadataMissing: 0,
  videoPlaySent: 0,
  heartbeatResume: 0,
  adStateRecovered: 0,
  sessionDiscarded: 0,
  unflushedCollected: 0,
  unflushedFailed: 0,
  pauseDebounced: 0,
  sessionIdRetry: 0
};

export type PlaySkipReason = 'disabled' | 'platform_off' | 'site_removed' | 'blocked' | 'music' | 'not_japanese';
