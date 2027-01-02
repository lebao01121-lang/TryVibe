import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import capacitorConfig, {
  DEFAULT_ALLOW_NAVIGATION,
  buildServerConfig,
  isLocalOrPrivateHost,
} from '../capacitor.config.js';

const BOOT_JS_PATH = path.resolve(__dirname, '..', 'www', 'boot.js');

interface BootHelpers {
  DEFAULT_PRODUCTION_URL: string;
  DEFAULT_DEV_URL: string;
  normalizeServerUrl: (raw: string, releaseLocked?: boolean) => string | null;
  normalizeDeepLinkPath: (rawUrl: string) => string;
}

function loadBootHelpers(): BootHelpers {
  const source = fs.readFileSync(BOOT_JS_PATH, 'utf8');
  const sandbox: Record<string, unknown> = {
    URL,
    decodeURIComponent,
    module: { exports: {} },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'boot.js' });
  return sandbox.__TRYVIBE_BOOT__ as BootHelpers;
}

describe('@atelier/mobile-capacitor', () => {
  describe('capacitorConfig metadata & plugins', () => {
    it('defines TryVibe Fashion Store app metadata and webDir', () => {
      expect(capacitorConfig.appId).toBe('vn.tryvibe.atelier');
      expect(capacitorConfig.appName).toBe('TryVibe Fashion Store');
      expect(capacitorConfig.webDir).toBe('www');
    });

    it('configures Smoked Espresso SplashScreen, StatusBar, and PushNotifications plugins', () => {
      expect(capacitorConfig.plugins?.SplashScreen).toMatchObject({
        backgroundColor: '#1C1410',
        launchAutoHide: true,
        launchShowDuration: 1200,
      });
      expect(capacitorConfig.plugins?.StatusBar).toMatchObject({
        style: 'DARK',
        backgroundColor: '#1C1410',
      });
      expect(capacitorConfig.plugins?.PushNotifications).toMatchObject({
        presentationOptions: ['badge', 'sound', 'alert'],
      });
    });

    it('exposes Android Emulator default loopback URL in www/boot.js', () => {
      const boot = loadBootHelpers();
      expect(boot.DEFAULT_DEV_URL).toBe('http://10.0.2.2:3000');
      expect(boot.DEFAULT_PRODUCTION_URL).toBe('https://tryvibe.vn');
    });
  });

  describe('buildServerConfig (non-production dev mode)', () => {
    it('omits server.url for empty, whitespace, or unset URLs so local www/ boot shell loads', () => {
      for (const empty of [undefined, '', '   ']) {
        const resolved = buildServerConfig(empty, { isProduction: false });
        expect(resolved.url).toBeUndefined();
        expect(resolved.allowNavigation).toEqual([...DEFAULT_ALLOW_NAVIGATION]);
      }
    });

    it('resolves HTTPS and HTTP emulator URLs with expected cleartext and trimmed slashes', () => {
      expect(buildServerConfig('https://shop.tryvibe.vn///', { isProduction: false })).toEqual({
        url: 'https://shop.tryvibe.vn',
        cleartext: false,
        androidScheme: 'https',
        iosScheme: 'capacitor',
        allowNavigation: [...DEFAULT_ALLOW_NAVIGATION, 'shop.tryvibe.vn'],
      });

      expect(buildServerConfig('https://www.tryvibe.vn///', { isProduction: false })).toEqual({
        url: 'https://www.tryvibe.vn',
        cleartext: false,
        androidScheme: 'https',
        iosScheme: 'capacitor',
        allowNavigation: [...DEFAULT_ALLOW_NAVIGATION],
      });

      expect(buildServerConfig('http://10.0.2.2:3000/', { isProduction: false })).toEqual({
        url: 'http://10.0.2.2:3000',
        cleartext: true,
        androidScheme: 'https',
        iosScheme: 'capacitor',
        allowNavigation: [...DEFAULT_ALLOW_NAVIGATION],
      });
    });

    it('appends custom LAN IP host into allowNavigation without mutating defaults', () => {
      const resolved = buildServerConfig('http://192.168.1.42:3000/', { isProduction: false });
      expect(resolved.url).toBe('http://192.168.1.42:3000');
      expect(resolved.cleartext).toBe(true);
      expect(resolved.allowNavigation).toContain('192.168.1.42');
      expect(DEFAULT_ALLOW_NAVIGATION).not.toContain('192.168.1.42');
      expect(isLocalOrPrivateHost('192.168.1.42')).toBe(true);
      expect(isLocalOrPrivateHost('shop.tryvibe.vn')).toBe(false);
    });

    it('rejects non-HTTP(S) schemes, credentials, and invalid URLs', () => {
      for (const bad of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'https://user:pass@tryvibe.vn',
        'not-a-valid-url',
      ]) {
        expect(() => buildServerConfig(bad, { isProduction: false })).toThrow();
      }
    });
  });

  describe('www/boot.js normalizeDeepLinkPath & normalizeServerUrl', () => {
    it('normalizes tryvibe:// custom scheme and verified App Link URLs into safe in-app routes', () => {
      const boot = loadBootHelpers();
      expect(boot.normalizeDeepLinkPath('tryvibe://phoi-do?share=LOOK-2026')).toBe(
        '/phoi-do?share=LOOK-2026',
      );
      expect(boot.normalizeDeepLinkPath('tryvibe://san-pham/ao-khoac-cashmere')).toBe(
        '/san-pham/ao-khoac-cashmere',
      );
      expect(boot.normalizeDeepLinkPath('tryvibe://auth/callback?ticket=abc123')).toBe(
        '/auth/callback?ticket=abc123',
      );
      expect(boot.normalizeDeepLinkPath('tryvibe://don-hang/ORD-99')).toBe('/don-hang/ORD-99');
      expect(boot.normalizeDeepLinkPath('tryvibe://')).toBe('/');
      expect(boot.normalizeDeepLinkPath('https://tryvibe.vn/phoi-do?share=XYZ')).toBe(
        '/phoi-do?share=XYZ',
      );
    });

    it('strictly blocks unsafe schemes, untrusted external hosts, and open-redirect/traversal payloads', () => {
      const boot = loadBootHelpers();
      const blocked = [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///sdcard/Download/payload.html',
        'vbscript:msgbox(1)',
        'https://evil.com/phoi-do',
        'https://tryvibe.vn.evil.com/auth/callback',
        '//evil.com/phoi-do',
        '/\\evil.com',
        'tryvibe://evil@phoi-do',
        'tryvibe://phoi-do:8080/x',
        'https://tryvibe.vn/phoi-do/../../etc/passwd',
        'tryvibe://phoi-do\r\nLocation: https://evil.com',
        '',
      ];
      for (const candidate of blocked) {
        expect(boot.normalizeDeepLinkPath(candidate)).toBe('');
      }
      expect(boot.normalizeServerUrl('javascript:alert(1)', false)).toBeNull();
      expect(boot.normalizeServerUrl('https://user:pass@tryvibe.vn', false)).toBeNull();
    });
  });
});
