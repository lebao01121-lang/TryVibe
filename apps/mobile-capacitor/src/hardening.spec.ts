import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  PRODUCTION_ALLOW_NAVIGATION,
  PRODUCTION_DEFAULT_URL,
  buildServerConfig,
  isLocalOrPrivateHost,
  isTrustedProductionHost,
} from '../capacitor.config.js';

const MOBILE_DIR = path.resolve(__dirname, '..');

const MANIFEST_PATH = path.join(
  MOBILE_DIR,
  'android',
  'app',
  'src',
  'main',
  'AndroidManifest.xml',
);
const NETWORK_SECURITY_PATH = path.join(
  MOBILE_DIR,
  'android',
  'app',
  'src',
  'main',
  'res',
  'xml',
  'network_security_config.xml',
);
const FILE_PATHS_XML_PATH = path.join(
  MOBILE_DIR,
  'android',
  'app',
  'src',
  'main',
  'res',
  'xml',
  'file_paths.xml',
);
const BUILD_GRADLE_PATH = path.join(MOBILE_DIR, 'android', 'app', 'build.gradle');
const PROGUARD_PATH = path.join(MOBILE_DIR, 'android', 'app', 'proguard-rules.pro');
const BOOT_JS_PATH = path.join(MOBILE_DIR, 'www', 'boot.js');
const INDEX_HTML_PATH = path.join(MOBILE_DIR, 'www', 'index.html');

interface BootHelpers {
  DEFAULT_PRODUCTION_URL: string;
  DEFAULT_DEV_URL: string;
  VERIFIED_APP_LINK_HOSTS: string[];
  isReleaseLocked: (overrideFlag?: boolean) => boolean;
  getDefaultServerUrl: (releaseLocked?: boolean) => string;
  isTrustedProductionHost: (hostname: string) => boolean;
  normalizeServerUrl: (raw: string, releaseLocked?: boolean) => string | null;
  normalizeDeepLinkPath: (rawUrl: string) => string;
}

function loadBootHelpers(options?: {
  releaseLockGlobal?: boolean;
  htmlReleaseMode?: string;
}): BootHelpers {
  const source = fs.readFileSync(BOOT_JS_PATH, 'utf8');
  const sandbox: Record<string, unknown> = {
    URL,
    decodeURIComponent,
    module: { exports: {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  if (typeof options?.releaseLockGlobal === 'boolean') {
    sandbox.__TRYVIBE_RELEASE_LOCK__ = options.releaseLockGlobal;
  }

  if (typeof options?.htmlReleaseMode === 'string') {
    sandbox.document = {
      documentElement: {
        getAttribute(attr: string) {
          return attr === 'data-release-mode' ? options.htmlReleaseMode : null;
        },
      },
    };
  }

  vm.runInNewContext(source, sandbox, { filename: 'boot.js' });
  return sandbox.__TRYVIBE_BOOT__ as BootHelpers;
}

describe('P0.6 Android Capacitor Production Hardening', () => {
  describe('capacitor.config.ts strict production mode', () => {
    it('defaults to https://tryvibe.vn with cleartext disabled and no local/emulator hosts in allowNavigation', () => {
      const server = buildServerConfig(undefined, { isProduction: true });

      expect(server.url).toBe(PRODUCTION_DEFAULT_URL);
      expect(server.url).toBe('https://tryvibe.vn');
      expect(server.cleartext).toBe(false);
      expect(server.androidScheme).toBe('https');
      expect(PRODUCTION_ALLOW_NAVIGATION).toEqual(['tryvibe.vn', 'www.tryvibe.vn']);
      expect(server.allowNavigation).toEqual([...PRODUCTION_ALLOW_NAVIGATION]);
      expect(server.allowNavigation).not.toContain('*.tryvibe.vn');
      expect(server.allowNavigation).not.toContain('localhost');
      expect(server.allowNavigation).not.toContain('127.0.0.1');
      expect(server.allowNavigation).not.toContain('10.0.2.2');
    });

    it('accepts valid HTTPS TryVibe subdomain in production and strips trailing slashes without wildcard allowNavigation', () => {
      const server = buildServerConfig('https://shop.tryvibe.vn///', { isProduction: true });

      expect(server.url).toBe('https://shop.tryvibe.vn');
      expect(server.cleartext).toBe(false);
      expect(server.allowNavigation).toEqual([
        'tryvibe.vn',
        'www.tryvibe.vn',
        'shop.tryvibe.vn',
      ]);
      expect(server.allowNavigation).not.toContain('*.tryvibe.vn');
    });

    it('rejects HTTP URLs and localhost/LAN/private IP targets in production mode', () => {
      const forbiddenProductionUrls = [
        'http://192.168.1.10:3000',
        'http://tryvibe.vn',
        'http://10.0.2.2:3000',
        'https://192.168.1.10:3000',
        'https://localhost:3000',
        'https://127.0.0.1:3000',
        'https://10.0.2.2:3000',
        'https://10.12.34.56',
        'https://172.16.0.5:3000',
        'https://[::1]:3000',
        'https://[fd0::1]:3000',
        'https://[fc::1]',
        'https://[fd00::1]',
        'https://evil.com',
        'https://tryvibe.vn.evil.com',
        'https://tryvibe.vn:8443',
        'https://user:pass@tryvibe.vn',
      ];

      for (const badUrl of forbiddenProductionUrls) {
        expect(() => buildServerConfig(badUrl, { isProduction: true })).toThrow();
      }

      expect(isLocalOrPrivateHost('fd0::1')).toBe(true);
      expect(isLocalOrPrivateHost('[fc::1]')).toBe(true);
      expect(isTrustedProductionHost('tryvibe.vn')).toBe(true);
      expect(isTrustedProductionHost('shop.tryvibe.vn')).toBe(true);
      expect(isTrustedProductionHost('tryvibe.vn.evil.com')).toBe(false);
    });

    it('preserves flexible local/LAN HTTP workflow in non-production dev mode', () => {
      const bootShell = buildServerConfig(undefined, { isProduction: false });
      expect(bootShell.url).toBeUndefined();
      expect(bootShell.allowNavigation).toContain('10.0.2.2');
      expect(bootShell.allowNavigation).toContain('localhost');

      const lanDev = buildServerConfig('http://192.168.1.10:3000/', { isProduction: false });
      expect(lanDev.url).toBe('http://192.168.1.10:3000');
      expect(lanDev.cleartext).toBe(true);
      expect(lanDev.allowNavigation).toContain('192.168.1.10');
    });
  });

  describe('AndroidManifest.xml hardening & App Links', () => {
    it('disables adb backup, attaches networkSecurityConfig, and declares autoVerify HTTPS App Links', () => {
      const manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');

      expect(manifest).toContain('android:allowBackup="false"');
      expect(manifest).toContain('android:fullBackupContent="false"');
      expect(manifest).not.toContain('android:allowBackup="true"');
      expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');

      // Verified HTTPS App Links intent filter
      expect(manifest).toMatch(
        /<intent-filter\s+android:autoVerify="true">[\s\S]*?android\.intent\.action\.VIEW[\s\S]*?android\.intent\.category\.DEFAULT[\s\S]*?android\.intent\.category\.BROWSABLE[\s\S]*?android:scheme="https"\s+android:host="tryvibe\.vn"[\s\S]*?android:scheme="https"\s+android:host="www\.tryvibe\.vn"[\s\S]*?<\/intent-filter>/,
      );

      // Existing custom scheme remains intact
      expect(manifest).toContain('<data android:scheme="tryvibe" />');
    });
  });

  describe('network_security_config.xml HTTPS enforcement & SPKI pinning', () => {
    it('blocks cleartext globally and configures SHA-256 pin-set for tryvibe.vn', () => {
      const xml = fs.readFileSync(NETWORK_SECURITY_PATH, 'utf8');

      expect(xml).toContain('<base-config cleartextTrafficPermitted="false">');
      expect(xml).toContain('<domain-config cleartextTrafficPermitted="false">');
      expect(xml).toContain('<domain includeSubdomains="true">tryvibe.vn</domain>');
      expect(xml).toMatch(/<pin-set\s+expiration="2028-12-31">/);

      const pins = [...xml.matchAll(/<pin\s+digest="SHA-256">([^<]+)<\/pin>/g)].map((m) => m[1]);
      expect(pins.length).toBeGreaterThanOrEqual(2);
      for (const pin of pins) {
        expect(Buffer.from(pin, 'base64').length).toBe(32);
      }

      expect(xml).toContain('<debug-overrides>');
    });
  });

  describe('Android Gradle R8/ProGuard & env-based release signing', () => {
    it('enables minifyEnabled, shrinkResources, optimize proguard, and env-driven signingConfigs', () => {
      const gradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');

      expect(gradle).toContain('minifyEnabled true');
      expect(gradle).toContain('shrinkResources true');
      expect(gradle).toContain("getDefaultProguardFile('proguard-android-optimize.txt')");
      expect(gradle).toContain("'proguard-rules.pro'");

      expect(gradle).toContain('signingConfigs');
      expect(gradle).toContain('TRYVIBE_KEYSTORE_PATH');
      expect(gradle).toContain('TRYVIBE_KEYSTORE_PASSWORD');
      expect(gradle).toContain('TRYVIBE_KEY_ALIAS');
      expect(gradle).toContain('TRYVIBE_KEY_PASSWORD');
      expect(gradle).toContain('enableV1Signing false');
      expect(gradle).toContain('enableV2Signing true');
      expect(gradle).toContain('enableV3Signing true');
      expect(gradle).toContain('signingConfig signingConfigs.release');

      const filePathsXml = fs.readFileSync(FILE_PATHS_XML_PATH, 'utf8');
      expect(filePathsXml).toContain('<external-files-path name="my_images" path="Pictures" />');
      expect(filePathsXml).toContain('<cache-path name="my_cache_images" path="." />');
      expect(filePathsXml).not.toContain('<external-path ');
    });

    it('retains Capacitor, WebView JavascriptInterface, and AndroidX classes in proguard-rules.pro', () => {
      const rules = fs.readFileSync(PROGUARD_PATH, 'utf8');

      expect(rules).toContain('com.getcapacitor.**');
      expect(rules).toContain('com.capacitorjs.plugins.**');
      expect(rules).toContain('vn.tryvibe.atelier.MainActivity');
      expect(rules).toContain('@android.webkit.JavascriptInterface');
    });
  });

  describe('www/boot.js & www/index.html release lock & App Links', () => {
    it('handles verified HTTPS App Links and tryvibe:// deep links while blocking phishing and traversal', () => {
      const boot = loadBootHelpers({ releaseLockGlobal: true });

      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn/san-pham/ao-linen')).toBe(
        '/san-pham/ao-linen',
      );
      expect(boot.normalizeDeepLinkPath('https://www.tryvibe.vn/phoi-do?share=LOOK-9#top')).toBe(
        '/phoi-do?share=LOOK-9#top',
      );
      expect(boot.normalizeDeepLinkPath('tryvibe://san-pham/ao-linen')).toBe('/san-pham/ao-linen');
      expect(boot.normalizeDeepLinkPath('tryvibe://don-hang/ORD-42?tab=track')).toBe(
        '/don-hang/ORD-42?tab=track',
      );

      // Untrusted origins, insecure HTTP, open-redirects, and traversal must all be rejected
      expect(boot.normalizeDeepLinkPath('https://evil.com/phish')).toBe('');
      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn.evil.com/phish')).toBe('');
      expect(boot.normalizeDeepLinkPath('http://tryvibe.vn/san-pham/ao-linen')).toBe('');
      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn/san-pham/../../etc/passwd')).toBe('');
      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn/san-pham/%2e%2e/secret')).toBe('');
      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn//evil.com/phish')).toBe('');
      expect(boot.normalizeDeepLinkPath('tryvibe://san-pham/../../etc/passwd')).toBe('');
      expect(boot.normalizeDeepLinkPath('javascript:alert(1)')).toBe('');
    });

    it('locks release mode to https://tryvibe.vn, rejects http:// and LAN URLs, and never falls back to 10.0.2.2', () => {
      const bootViaFlag = loadBootHelpers({ releaseLockGlobal: true });
      expect(bootViaFlag.isReleaseLocked()).toBe(true);
      expect(bootViaFlag.getDefaultServerUrl()).toBe('https://tryvibe.vn');
      expect(bootViaFlag.normalizeServerUrl('https://tryvibe.vn/')).toBe('https://tryvibe.vn');
      expect(bootViaFlag.normalizeServerUrl('http://tryvibe.vn')).toBeNull();
      expect(bootViaFlag.normalizeServerUrl('http://10.0.2.2:3000')).toBeNull();
      expect(bootViaFlag.normalizeServerUrl('http://192.168.1.10:3000')).toBeNull();
      expect(bootViaFlag.normalizeServerUrl('https://evil.com')).toBeNull();

      const bootViaHtmlAttr = loadBootHelpers({ htmlReleaseMode: 'production' });
      expect(bootViaHtmlAttr.isReleaseLocked()).toBe(true);
      expect(bootViaHtmlAttr.getDefaultServerUrl()).toBe('https://tryvibe.vn');
      expect(bootViaHtmlAttr.normalizeServerUrl('http://10.0.2.2:3000')).toBeNull();

      // Dev mode keeps flexible emulator/LAN fallback intact
      const bootDev = loadBootHelpers({ htmlReleaseMode: 'development' });
      expect(bootDev.isReleaseLocked()).toBe(false);
      expect(bootDev.getDefaultServerUrl()).toBe('http://10.0.2.2:3000');
      expect(bootDev.normalizeServerUrl('http://10.0.2.2:3000')).toBe('http://10.0.2.2:3000');
      expect(bootDev.normalizeServerUrl('http://192.168.1.25:3000')).toBe(
        'http://192.168.1.25:3000',
      );
    });

    it('hides #setup-panel in www/index.html when data-release-mode="production" is set', () => {
      const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
      expect(html).toContain('data-release-mode=');
      expect(html).toContain('data-production-url="https://tryvibe.vn"');
      expect(html).toContain("html[data-release-mode='production'] #setup-panel");
      expect(html).toContain('id="release-retry-panel"');
    });
  });
});
