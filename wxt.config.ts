import { defineConfig } from 'wxt';

export default defineConfig({
  srcDir: 'src',
  outDir: 'dist',

  zip: {
    excludeSources: ['AGENTS.md', 'docs', 'docs/**', '.agents/**', '.codex/**', 'web-ext-artifacts', 'web-ext-artifacts/**'],
  },

  // readers + custom-sites wildcard stay optional-only
  hooks: {
    'build:manifestGenerated'(_wxt, manifest) {
      // no content script adds these, so a hit is a config error
      const NEVER_REQUIRED = ['http://127.0.0.1:7275/*', 'http://127.0.0.1:55000/*', 'http://127.0.0.1/*'];
      const declared = [...(manifest.host_permissions ?? []), ...(Array.isArray(manifest.permissions) ? manifest.permissions : [])];
      if (declared.some(p => NEVER_REQUIRED.includes(p))) {
        throw new Error('GSM hosts must stay optional');
      }
      const OPTIONAL_ONLY = [
        'http://localhost:13579/*',
        'http://127.0.0.1:13579/*',
        'http://127.0.0.1:7275/*',
        'http://127.0.0.1:55000/*',
        'http://127.0.0.1/*',
        '*://reader.mokuro.app/*',
        '*://reader.ttsu.app/*',
        '*://ttu-ebook.web.app/*',
        'https://*/*'
      ];
      const keep = (p: string): boolean => !OPTIONAL_ONLY.includes(p);
      if (manifest.host_permissions) {
        manifest.host_permissions = manifest.host_permissions.filter(keep);
      }
      if (Array.isArray(manifest.permissions)) {
        manifest.permissions = manifest.permissions.filter(keep);
      }
      const matchesOptionalOnly = (m: string): boolean =>
        m.includes(':13579/') ||
        m.includes(':7275/') ||
        m.includes(':55000/') ||
        m === 'http://127.0.0.1/*' ||
        m.includes('reader.mokuro.app') ||
        m.includes('reader.ttsu.app') ||
        m.includes('ttu-ebook.web.app') ||
        m === 'https://*/*';
      const inScripts = (manifest.content_scripts ?? []).some(
        cs => (cs.matches ?? []).some(matchesOptionalOnly)
      );
      const inRequired = (manifest.host_permissions ?? []).some((p: string) => OPTIONAL_ONLY.includes(p))
        || (Array.isArray(manifest.permissions) && manifest.permissions.some(p => OPTIONAL_ONLY.includes(p)));
      if (inScripts || inRequired) {
        throw new Error('optional-only hosts must not be in required perms or content_scripts');
      }
    }
  },

  manifest: ({ manifestVersion }) => ({
    name: 'jp343 Track Your Japanese Immersion',
    version: '2.20.1',
    description: 'Automatically track time spent watching Japanese videos, listening to podcasts and reading books or manga. No account needed.',

    browser_specific_settings: {
      gecko: {
        id: 'tracker@jp343.com',
        strict_min_version: '140.0',
        data_collection_permissions: {
          required: ['browsingActivity', 'websiteActivity'],
          optional: ['technicalAndInteraction']
        }
      },
      gecko_android: {
        strict_min_version: '128.0'
      }
    },

    permissions: [
      'storage',
      'unlimitedStorage',
      'tabs',
      'alarms',
      'contextMenus',
      'notifications',
      ...(manifestVersion === 3 ? ['scripting'] : [])
    ],

    host_permissions: [
      '*://*.youtube.com/*',
      '*://*.netflix.com/*',
      '*://*.crunchyroll.com/*',
      '*://*.primevideo.com/*',
      '*://*.amazon.com/*',
      '*://*.amazon.de/*',
      '*://*.amazon.co.jp/*',
      '*://*.amazon.com.br/*',
      '*://*.disneyplus.com/*',
      '*://*.cijapanese.com/*',
      '*://*.nijapanese.com/*',
      '*://*.nihongo-jikan.com/*',
      '*://open.spotify.com/*',
      '*://*.twitch.tv/*',
      '*://app.asbplayer.dev/*',
      '*://jp343.com/*',
      '*://*.jp343.com/*',
      ...(process.env.NODE_ENV !== 'production' ? [
        '*://localhost/*',
        '*://127.0.0.1/*'
      ] : [])
    ],

    // requested at runtime
    ...(manifestVersion === 3
      ? { optional_host_permissions: [
          'https://*/*',
          'http://127.0.0.1:8765/*',
          'http://localhost:13579/*',
          'http://127.0.0.1:13579/*',
          'http://127.0.0.1:7275/*',
          'http://127.0.0.1:55000/*',
          '*://reader.mokuro.app/*',
          '*://reader.ttsu.app/*',
          '*://ttu-ebook.web.app/*'
        ] }
      : { optional_permissions: [
          'https://*/*',
          'http://127.0.0.1:8765/*',
          'http://localhost:13579/*',
          'http://127.0.0.1:13579/*',
          // Firefox ignores ports in match patterns
          'http://127.0.0.1/*',
          '*://reader.mokuro.app/*',
          '*://reader.ttsu.app/*',
          '*://ttu-ebook.web.app/*'
        ] }),

    commands: {
      'toggle-tracking': {
        description: 'Start or stop tracking the current page'
      },
      'toggle-pause': {
        description: 'Pause or resume time tracking'
      }
    },

    icons: {
      16: 'icon/icon-16.png',
      32: 'icon/icon-32.png',
      48: 'icon/icon-48.png',
      128: 'icon/icon-128.png'
    },

    content_security_policy: {
      extension_pages: "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: blob: data:; connect-src 'self' https://jp343.com http://127.0.0.1:8765 http://localhost:13579 http://127.0.0.1:13579 http://127.0.0.1:7275 http://127.0.0.1:55000; object-src 'self'"
    },

    web_accessible_resources: [
      {
        resources: ['inject-user-state.js'],
        matches: [
          '*://jp343.com/*',
          '*://*.jp343.com/*',
          ...(process.env.NODE_ENV !== 'production' ? [
            '*://localhost/*',
            '*://127.0.0.1/*'
          ] : [])
        ]
      },
      {
        resources: ['inject-yt-original-title.js'],
        matches: ['*://*.youtube.com/*']
      },
      {
        resources: ['inject-yt-innertube-title.js'],
        matches: ['*://*.youtube.com/*']
      },
      {
        resources: ['inject-yt-captions.js'],
        matches: ['*://*.youtube.com/*']
      },
      {
        resources: ['inject-twitch-meta.js'],
        matches: ['*://*.twitch.tv/*']
      }
    ]
  }),

  browser: 'chrome'
});
