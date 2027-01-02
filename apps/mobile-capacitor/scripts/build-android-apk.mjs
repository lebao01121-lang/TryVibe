#!/usr/bin/env node
/**
 * TryVibe Atelier — Safe Android Debug & Production Release Builder
 * (`pnpm --filter @atelier/mobile-capacitor android:apk [-- --release]`)
 *
 * Guarantees:
 *   1. Isolates GRADLE_USER_HOME into `<repo>/.project-data/gradle-home` (0 bytes written to C: drive).
 *   2. Auto-detects JAVA_HOME (JDK 21 preferred for Capacitor 7) and ANDROID_HOME.
 *   3. Default (Debug): runs `npx cap sync android` + `gradlew assembleDebug --no-daemon`,
 *      copying `.apk` strictly into `<repo>/.project-data/mobile-builds/tryvibe-atelier-debug.apk`.
 *   4. Release (`--release`): forces `CAPACITOR_ENV=production` (`https://tryvibe.vn`, cleartext=false),
 *      locks synced web fallback shell to `data-release-mode="production"`,
 *      validates signing env vars (`TRYVIBE_KEYSTORE_PATH`, `TRYVIBE_KEYSTORE_PASSWORD`,
 *      `TRYVIBE_KEY_ALIAS`, `TRYVIBE_KEY_PASSWORD`), builds R8-minified `.aab` + `.apk`
 *      (`bundleRelease assembleRelease --no-daemon`), copies outputs into `.project-data/mobile-builds/`,
 *      and verifies signed APK signatures via `apksigner verify`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOBILE_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(MOBILE_DIR, '..', '..');

const IS_WIN = process.platform === 'win32';
const GRADLE_USER_HOME =
  process.env.GRADLE_USER_HOME && process.env.GRADLE_USER_HOME.trim()
    ? process.env.GRADLE_USER_HOME.trim()
    : path.join(REPO_ROOT, '.project-data', 'gradle-home');
const OUTPUT_DIR = path.join(REPO_ROOT, '.project-data', 'mobile-builds');
const ANDROID_DIR = path.join(MOBILE_DIR, 'android');

const OUTPUT_DEBUG_APK = path.join(OUTPUT_DIR, 'tryvibe-atelier-debug.apk');
const OUTPUT_RELEASE_APK = path.join(OUTPUT_DIR, 'tryvibe-atelier-release.apk');
const OUTPUT_RELEASE_UNSIGNED_APK = path.join(OUTPUT_DIR, 'tryvibe-atelier-release-unsigned.apk');
const OUTPUT_RELEASE_AAB = path.join(OUTPUT_DIR, 'tryvibe-atelier-release.aab');

const GRADLE_DEBUG_APK_PATH = path.join(
  ANDROID_DIR,
  'app',
  'build',
  'outputs',
  'apk',
  'debug',
  'app-debug.apk',
);
const GRADLE_RELEASE_SIGNED_APK_PATH = path.join(
  ANDROID_DIR,
  'app',
  'build',
  'outputs',
  'apk',
  'release',
  'app-release.apk',
);
const GRADLE_RELEASE_UNSIGNED_APK_PATH = path.join(
  ANDROID_DIR,
  'app',
  'build',
  'outputs',
  'apk',
  'release',
  'app-release-unsigned.apk',
);
const GRADLE_RELEASE_AAB_PATH = path.join(
  ANDROID_DIR,
  'app',
  'build',
  'outputs',
  'bundle',
  'release',
  'app-release.aab',
);
const SYNCED_INDEX_HTML_PATH = path.join(
  ANDROID_DIR,
  'app',
  'src',
  'main',
  'assets',
  'public',
  'index.html',
);

const REQUIRED_SIGNING_ENV_VARS = [
  'TRYVIBE_KEYSTORE_PATH',
  'TRYVIBE_KEYSTORE_PASSWORD',
  'TRYVIBE_KEY_ALIAS',
  'TRYVIBE_KEY_PASSWORD',
];

function getJavaMajorVersion(javaHome) {
  const javaBin = path.join(javaHome, 'bin', IS_WIN ? 'java.exe' : 'java');
  if (!fs.existsSync(javaBin)) {
    return null;
  }
  const probe = spawnSync(javaBin, ['-version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = `${probe.stdout || ''}\n${probe.stderr || ''}`;
  const match = output.match(/version\s+"(\d+)(?:\.(\d+))?/);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

function listSubdirs(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return [];
  }
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(dirPath, entry.name));
  } catch {
    return [];
  }
}

function detectJavaHome() {
  if (process.env.CAPACITOR_JAVA_HOME && getJavaMajorVersion(process.env.CAPACITOR_JAVA_HOME)) {
    return process.env.CAPACITOR_JAVA_HOME;
  }

  const jdksInHome = listSubdirs(path.join(os.homedir(), '.jdks'));
  const candidates = Array.from(
    new Set(
      [
        process.env.JAVA_HOME,
        ...jdksInHome,
        IS_WIN ? 'D:\\dev\\jdk-21' : undefined,
        IS_WIN ? 'C:\\Program Files\\Eclipse Adoptium\\jdk-21' : undefined,
        IS_WIN ? 'C:\\Program Files\\Java\\jdk-21' : undefined,
        IS_WIN ? 'C:\\Program Files\\Android\\Android Studio\\jbr' : undefined,
        IS_WIN ? 'D:\\dev\\jdk-17' : undefined,
        IS_WIN ? 'C:\\Program Files\\Eclipse Adoptium\\jdk-17' : undefined,
      ].filter((candidate) => Boolean(candidate && candidate.trim())),
    ),
  );

  // Capacitor 7 targets JavaVersion.VERSION_21 with Gradle 8.11 (supports JDK 21..23).
  const detected = candidates
    .map((dir) => ({ dir, major: getJavaMajorVersion(dir) }))
    .filter((entry) => entry.major !== null);

  const ideal21 = detected.find((entry) => entry.major === 21);
  if (ideal21) {
    return ideal21.dir;
  }
  const compatible = detected.find((entry) => entry.major >= 21 && entry.major <= 23);
  if (compatible) {
    return compatible.dir;
  }
  return detected[0]?.dir ?? null;
}

function detectAndroidHome() {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    IS_WIN ? path.join(localAppData, 'Android', 'Sdk') : undefined,
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Android', 'sdk')
      : path.join(os.homedir(), 'Android', 'Sdk'),
  ].filter((candidate) => Boolean(candidate && candidate.trim()));

  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  return null;
}

function detectApkSigner(androidHome) {
  const buildToolsDir = path.join(androidHome, 'build-tools');
  const versions = listSubdirs(buildToolsDir).sort((a, b) =>
    path.basename(b).localeCompare(path.basename(a), undefined, { numeric: true }),
  );
  const binName = IS_WIN ? 'apksigner.bat' : 'apksigner';
  for (const dir of versions) {
    const candidate = path.join(dir, binName);
    if (fs.existsSync(candidate)) {
      return { binDir: dir, binName, fullPath: candidate };
    }
  }
  return null;
}

function writeAndroidLocalProperties(androidHome) {
  const escapedSdkDir = androidHome.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  const localPropsPath = path.join(ANDROID_DIR, 'local.properties');
  const content = `# Auto-generated by scripts/build-android-apk.mjs (gitignored)\nsdk.dir=${escapedSdkDir}\n`;
  fs.writeFileSync(localPropsPath, content, 'utf8');
}

function lockSyncedHtmlToProduction() {
  if (!fs.existsSync(SYNCED_INDEX_HTML_PATH)) {
    return;
  }
  const html = fs.readFileSync(SYNCED_INDEX_HTML_PATH, 'utf8');
  const updated = html.replace(
    /data-release-mode="[^"]*"/i,
    'data-release-mode="production"',
  );
  if (updated !== html) {
    fs.writeFileSync(SYNCED_INDEX_HTML_PATH, updated, 'utf8');
    console.log(
      '[android:apk] Locked synced fallback shell to data-release-mode="production" (gitignored assets/public/index.html).',
    );
  }
}

function quoteWinArg(arg) {
  if (!IS_WIN) {
    return arg;
  }
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function runStep(label, command, args, cwd, env) {
  console.log(`\n[android:apk] ${label}`);
  console.log(`  $ ${command} ${args.join(' ')}`);
  const finalArgs = IS_WIN ? args.map(quoteWinArg) : args;
  const result = spawnSync(command, finalArgs, {
    cwd,
    env,
    stdio: 'inherit',
    shell: IS_WIN,
  });

  if (result.error) {
    console.error(`[android:apk] FAILED (${label}): ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[android:apk] FAILED (${label}) with exit code ${result.status}`);
    process.exit(result.status ?? 1);
  }
}

function checkReleaseSigningEnv(allowUnsigned) {
  const missing = REQUIRED_SIGNING_ENV_VARS.filter(
    (name) => !process.env[name] || !process.env[name].trim(),
  );
  const keystorePath = (process.env.TRYVIBE_KEYSTORE_PATH || '').trim();
  const keystoreExists = Boolean(keystorePath && fs.existsSync(keystorePath));

  if (missing.length === 0 && keystoreExists) {
    return { signed: true, keystorePath };
  }

  if (allowUnsigned) {
    console.warn(
      '[android:apk] WARN: --allow-unsigned enabled; building unsigned release AAB/APK for R8 verification only (NOT Play-Store ready).',
    );
    return { signed: false, keystorePath: null };
  }

  console.error('[android:apk] ERROR: Release signing credentials are incomplete or missing.');
  if (missing.length > 0) {
    console.error(`  Missing env vars : ${missing.join(', ')}`);
  }
  if (keystorePath && !keystoreExists) {
    console.error(`  Keystore missing : ${keystorePath}`);
  }
  console.error(
    '  Set all 4 signing env vars (never commit keystores into git) or pass `--allow-unsigned` for an unsigned R8 dry-run.',
  );
  process.exit(1);
}

function main() {
  const cliArgs = new Set(process.argv.slice(2));
  const isRelease = cliArgs.has('--release');
  const allowUnsigned = cliArgs.has('--allow-unsigned');

  const javaHome = detectJavaHome();
  if (!javaHome) {
    console.error(
      '[android:apk] ERROR: JAVA_HOME (JDK 21/17+) not found. Set JAVA_HOME or install JDK at D:\\dev\\jdk-21.',
    );
    process.exit(1);
  }

  const androidHome = detectAndroidHome();
  if (!androidHome) {
    console.error(
      '[android:apk] ERROR: ANDROID_HOME not found. Set ANDROID_HOME or install Android SDK in %LOCALAPPDATA%\\Android\\Sdk.',
    );
    process.exit(1);
  }

  if (!fs.existsSync(ANDROID_DIR)) {
    console.error(
      '[android:apk] ERROR: apps/mobile-capacitor/android does not exist yet.\n' +
        '  Run `pnpm --filter @atelier/mobile-capacitor cap:add:android` first.',
    );
    process.exit(1);
  }

  const signingState = isRelease
    ? checkReleaseSigningEnv(allowUnsigned)
    : { signed: false, keystorePath: null };

  const apkSigner = isRelease && signingState.signed ? detectApkSigner(androidHome) : null;
  if (isRelease && signingState.signed && !apkSigner) {
    console.error(
      `[android:apk] ERROR: apksigner not found under ${path.join(androidHome, 'build-tools')}. Install Android SDK Build-Tools.`,
    );
    process.exit(1);
  }

  fs.mkdirSync(GRADLE_USER_HOME, { recursive: true });
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  writeAndroidLocalProperties(androidHome);

  const pathDelimiter = path.delimiter;
  const extraPaths = [
    path.join(javaHome, 'bin'),
    path.join(androidHome, 'platform-tools'),
    path.join(androidHome, 'cmdline-tools', 'latest', 'bin'),
    ...(apkSigner ? [apkSigner.binDir] : []),
  ];

  const effectiveServerUrl = isRelease
    ? (process.env.CAPACITOR_SERVER_URL || 'https://tryvibe.vn').trim()
    : process.env.CAPACITOR_SERVER_URL;

  const env = {
    ...process.env,
    GRADLE_USER_HOME,
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidHome,
    ANDROID_SDK_ROOT: androidHome,
    PATH: `${extraPaths.join(pathDelimiter)}${pathDelimiter}${process.env.PATH || ''}`,
    ...(isRelease
      ? {
          CAPACITOR_ENV: 'production',
          NODE_ENV: 'production',
          CAPACITOR_SERVER_URL: effectiveServerUrl,
        }
      : {}),
  };

  const modeLabel = isRelease
    ? signingState.signed
      ? 'PRODUCTION RELEASE (SIGNED AAB + APK)'
      : 'PRODUCTION RELEASE (UNSIGNED R8 DRY-RUN)'
    : 'DEBUG APK';

  console.log('====================================================================');
  console.log(` TryVibe Atelier — Capacitor Android Builder [${modeLabel}]`);
  console.log('====================================================================');
  console.log(`  GRADLE_USER_HOME     : ${GRADLE_USER_HOME}`);
  console.log(`  JAVA_HOME            : ${javaHome}`);
  console.log(`  ANDROID_HOME         : ${androidHome}`);
  console.log(
    `  CAPACITOR_SERVER_URL : ${effectiveServerUrl || '(unset — uses www/ boot shell)'}`,
  );
  if (isRelease) {
    console.log(`  OUTPUT_AAB           : ${OUTPUT_RELEASE_AAB}`);
    console.log(
      `  OUTPUT_APK           : ${signingState.signed ? OUTPUT_RELEASE_APK : OUTPUT_RELEASE_UNSIGNED_APK}`,
    );
    console.log(
      `  RELEASE_SIGNING      : ${signingState.signed ? `ENABLED (${signingState.keystorePath})` : 'UNSIGNED DRY-RUN'}`,
    );
  } else {
    console.log(`  OUTPUT_APK           : ${OUTPUT_DEBUG_APK}`);
  }

  const gradlewCmd = IS_WIN ? 'gradlew.bat' : './gradlew';

  if (!isRelease) {
    runStep(
      '1/2 Sync Capacitor web shell & plugins to Android',
      'npx',
      ['cap', 'sync', 'android'],
      MOBILE_DIR,
      env,
    );

    runStep(
      '2/2 Assemble Android Debug APK via Gradle (isolated cache)',
      gradlewCmd,
      ['assembleDebug', '--no-daemon'],
      ANDROID_DIR,
      env,
    );

    if (!fs.existsSync(GRADLE_DEBUG_APK_PATH)) {
      console.error(`[android:apk] ERROR: Expected APK not found at ${GRADLE_DEBUG_APK_PATH}`);
      process.exit(1);
    }

    fs.copyFileSync(GRADLE_DEBUG_APK_PATH, OUTPUT_DEBUG_APK);
    const sizeMb = (fs.statSync(OUTPUT_DEBUG_APK).size / (1024 * 1024)).toFixed(2);

    console.log('\n====================================================================');
    console.log(` [PASS] Debug APK ready: ${OUTPUT_DEBUG_APK} (${sizeMb} MB)`);
    console.log(`        Install        : adb install -r "${OUTPUT_DEBUG_APK}"`);
    console.log('====================================================================');
    return;
  }

  // Release workflow
  const totalSteps = signingState.signed ? 3 : 2;
  runStep(
    `1/${totalSteps} Sync Capacitor production config & plugins to Android`,
    'npx',
    ['cap', 'sync', 'android'],
    MOBILE_DIR,
    env,
  );

  lockSyncedHtmlToProduction();

  runStep(
    `2/${totalSteps} Build R8-minified Release AAB + APK via Gradle (isolated cache)`,
    gradlewCmd,
    ['bundleRelease', 'assembleRelease', '--no-daemon'],
    ANDROID_DIR,
    env,
  );

  if (!fs.existsSync(GRADLE_RELEASE_AAB_PATH)) {
    console.error(`[android:apk] ERROR: Expected AAB not found at ${GRADLE_RELEASE_AAB_PATH}`);
    process.exit(1);
  }
  fs.copyFileSync(GRADLE_RELEASE_AAB_PATH, OUTPUT_RELEASE_AAB);

  const sourceReleaseApk = signingState.signed
    ? GRADLE_RELEASE_SIGNED_APK_PATH
    : GRADLE_RELEASE_UNSIGNED_APK_PATH;
  const targetReleaseApk = signingState.signed
    ? OUTPUT_RELEASE_APK
    : OUTPUT_RELEASE_UNSIGNED_APK;

  if (!fs.existsSync(sourceReleaseApk)) {
    console.error(`[android:apk] ERROR: Expected Release APK not found at ${sourceReleaseApk}`);
    process.exit(1);
  }
  fs.copyFileSync(sourceReleaseApk, targetReleaseApk);

  if (signingState.signed && apkSigner) {
    runStep(
      `3/${totalSteps} Verify Release APK signature via apksigner`,
      apkSigner.binName,
      ['verify', '--verbose', '--print-certs', targetReleaseApk],
      MOBILE_DIR,
      env,
    );
  }

  const aabMb = (fs.statSync(OUTPUT_RELEASE_AAB).size / (1024 * 1024)).toFixed(2);
  const apkMb = (fs.statSync(targetReleaseApk).size / (1024 * 1024)).toFixed(2);

  console.log('\n====================================================================');
  console.log(` [PASS] Release AAB ready: ${OUTPUT_RELEASE_AAB} (${aabMb} MB)`);
  console.log(` [PASS] Release APK ready: ${targetReleaseApk} (${apkMb} MB)`);
  if (signingState.signed) {
    console.log('        Signature        : VERIFIED (apksigner verify PASS)');
    console.log('        Google Play      : Upload the .aab bundle to Play Console');
  } else {
    console.log('        Signature        : UNSIGNED DRY-RUN (set TRYVIBE_KEYSTORE_* to sign)');
  }
  console.log('====================================================================');
}

main();
