# TryVibe Atelier · Capacitor Mobile Wrapper (`@atelier/mobile-capacitor`)

Workspace đóng gói ứng dụng di động native (Android `.apk` / `.aab`, iOS `.ipa`) cho **TryVibe Storefront (`:3000`)** bằng **Capacitor 7**, giữ nguyên thẩm mỹ Quiet Luxury (`#1C1410` Smoked Espresso · `#EBCF8F` Champagne Gold · `#FBF7EF` Warm Ivory), kiến trúc Zero-Trust Dual-Mode Auth, và lớp gia cố bảo mật Production Hardening (P0.6).

---

## 1. Khởi chạy nền tảng TryVibe cục bộ

Trước khi mở ứng dụng trên Emulator hoặc điện thoại thật cùng mạng Wi-Fi, khởi chạy toàn bộ backend microservices (`:4000..:4019`) và Storefront (`:3000`) tại thư mục gốc repo:

```powershell
# Khởi chạy full stack Local Dev Harness (hoặc Docker)
./run
```

> Lưu ý: Kiểm tra Storefront hoạt động tại `http://localhost:3000` và `http://localhost:3000/manifest.webmanifest`.

---

## 2. Khởi tạo & Build Android Debug APK (An toàn trên ổ `D:`)

### Bước 1: Tạo thư mục native Android (chạy 1 lần đầu)

```powershell
pnpm --filter @atelier/mobile-capacitor cap:add:android
```

### Bước 2: Build Debug APK bằng script cô lập Gradle

```powershell
pnpm --filter @atelier/mobile-capacitor android:apk
```

Script `scripts/build-android-apk.mjs` tự động thực hiện:
1. Cô lập `GRADLE_USER_HOME` vào `.project-data/gradle-home` (**0 byte rác trên ổ `C:`**).
2. Tự nhận diện `JAVA_HOME` (ưu tiên JDK 21 cho Capacitor 7) và `ANDROID_HOME` (`%LOCALAPPDATA%\Android\Sdk`).
3. Đồng bộ Capacitor (`npx cap sync android`) và biên dịch Gradle (`gradlew assembleDebug --no-daemon`).
4. Sao chép file `.apk` đầu ra về:
   ```text
   .project-data/mobile-builds/tryvibe-atelier-debug.apk
   ```
   *(Nằm hoàn toàn trong `.project-data/` và bị `.gitignore` chặn — không bao giờ làm bẩn git).*

### Tùy chọn Debug: Trỏ APK tới URL nội bộ (`CAPACITOR_SERVER_URL`)

- **Mặc định (không đặt biến môi trường)**: Ứng dụng nạp màn hình khởi động Quiet Luxury (`www/index.html`) ở chế độ `development`, cho phép chọn nhanh `http://10.0.2.2:3000` (Android Emulator) hoặc nhập IP LAN (ví dụ `http://192.168.1.25:3000`) và lưu bền vững qua `@capacitor/preferences`.
- **Chế độ Production (`CAPACITOR_ENV=production` hoặc `NODE_ENV=production`)**:
  - Tự động mặc định `https://tryvibe.vn`, ép `cleartext: false`, khóa `allowNavigation` chỉ còn `['tryvibe.vn', '*.tryvibe.vn']`.
  - **Từ chối ngay (throw Error)** mọi giao thức `http://` và mọi địa chỉ `localhost`, `127.0.0.1`, `10.0.2.2`, `192.168.*`, `10.*`.
  - Khóa màn hình fallback `www/index.html` ở `data-release-mode="production"` (ẩn hoàn toàn `#setup-panel`, không cho nhập IP LAN).

---

## 3. Build Android Production Release (`.aab` Google Play + Signed `.apk` + R8)

Bản Release bật đầy đủ **R8 code shrinking (`minifyEnabled true`)**, **resource shrinking (`shrinkResources true`)**, **APK Signing v1/v2/v3**, và kiểm chứng chữ ký tự động bằng **`apksigner verify`**.

### Bước 1: Tạo Keystore phát hành (lưu NGOÀI thư mục Git, ví dụ `D:\.secrets\`)

```powershell
New-Item -ItemType Directory -Force -Path "D:\.secrets"
keytool -genkeypair -v -storetype PKCS12 `
  -keystore "D:\.secrets\tryvibe-release.keystore" `
  -alias tryvibe-upload `
  -keyalg RSA -keysize 4096 -validity 10000
```

> Tuyệt đối **KHÔNG** lưu file `.keystore` / `.jks` trong repository và **KHÔNG** hardcode mật khẩu trong `build.gradle`.

### Bước 2: Cập nhật SPKI SHA-256 Certificate Pins trước khi phát hành Google Play

Mở `android/app/src/main/res/xml/network_security_config.xml` và xác minh/cập nhật cả **primary pin** lẫn **backup pin** (tối thiểu 2 pin để xoay vòng chứng chỉ không làm khóa người dùng):

```bash
openssl s_client -servername tryvibe.vn -connect tryvibe.vn:443 </dev/null 2>/dev/null \
  | openssl x509 -pubkey -noout \
  | openssl pkey -pubin -outform der \
  | openssl dgst -sha256 -binary \
  | openssl enc -base64
```

### Bước 3: Biên dịch & kiểm chứng chữ ký Release `.aab` + `.apk`

```powershell
$env:TRYVIBE_KEYSTORE_PATH     = "D:\.secrets\tryvibe-release.keystore"
$env:TRYVIBE_KEYSTORE_PASSWORD = "<store-password>"
$env:TRYVIBE_KEY_ALIAS         = "tryvibe-upload"
$env:TRYVIBE_KEY_PASSWORD      = "<key-password>"
$env:CAPACITOR_SERVER_URL      = "https://tryvibe.vn"

node apps/mobile-capacitor/scripts/build-android-apk.mjs --release
```

Đầu ra an toàn (gitignored trên ổ `D:`):
- `.project-data/mobile-builds/tryvibe-atelier-release.aab` — tải lên Google Play Console.
- `.project-data/mobile-builds/tryvibe-atelier-release.apk` — đã chạy `apksigner verify --verbose --print-certs`.

> Kiểm thử khô R8/AAB trong CI không có keystore:
> `node apps/mobile-capacitor/scripts/build-android-apk.mjs --release --allow-unsigned`

---

## 4. Cài đặt lên Android Emulator hoặc điện thoại qua `adb`

```powershell
# Kiểm tra thiết bị đang kết nối
adb devices

# Cài đặt (hoặc nâng cấp đè) bản Debug APK
adb install -r .project-data/mobile-builds/tryvibe-atelier-debug.apk
```

- **Trên Android Emulator**: Địa chỉ mặc định `http://10.0.2.2:3000` kết nối trực tiếp tới `localhost:3000` trên máy chủ Windows.
- **Trên điện thoại thật (cùng Wi-Fi)**: Mở app → nhập `http://<IP-LAN-máy-tính>:3000` trên màn hình cấu hình → bấm **Lưu địa chỉ & Mở TryVibe**.

---

## 5. Build iOS `.ipa` (Thực hiện trên macOS + Xcode)

Yêu cầu máy Mac cài sẵn **Xcode 16+**, **Xcode Command Line Tools** và **CocoaPods**:

```bash
# 1. Cài dependencies workspace tại thư mục gốc repo
pnpm install

# 2. Tạo dự án native iOS (lần đầu)
pnpm --filter @atelier/mobile-capacitor cap:add:ios

# 3. Đặt cấu hình Storefront Production
export CAPACITOR_ENV="production"
export CAPACITOR_SERVER_URL="https://tryvibe.vn"

# 4. Đồng bộ web shell, plugins & CocoaPods
pnpm --filter @atelier/mobile-capacitor cap:sync

# 5. Mở Xcode workspace để ký chứng chỉ (Signing & Capabilities)
npx --prefix apps/mobile-capacitor cap open ios
```

Trong Xcode:
1. Chọn target **App** → cấu hình **Team / Bundle Identifier (`vn.tryvibe.atelier`)** và bật Associated Domains (`applinks:tryvibe.vn`, `applinks:www.tryvibe.vn`) cùng URL Scheme `tryvibe://`.
2. Chọn thiết bị **Any iOS Device (arm64)** → menu **Product → Archive**.
3. Trong cửa sổ **Organizer** → **Distribute App** → chọn **App Store Connect** / **Ad Hoc** / **Enterprise** để xuất file `.ipa`.

---

## 6. Kiểm thử & Bảo mật (P0.6 Hardening Invariants)

```powershell
# Chạy unit tests cấu hình, Deep Link & Production Hardening (Vitest)
pnpm --filter @atelier/mobile-capacitor test

# Kiểm tra TypeScript & ESLint
pnpm --filter @atelier/mobile-capacitor typecheck
pnpm --filter @atelier/mobile-capacitor lint
```

Các chốt chặn bảo mật đang được kiểm thử tự động trong `src/hardening.spec.ts`:
- **Manifest Hardening**: `android:allowBackup="false"`, `android:fullBackupContent="false"`, `android:networkSecurityConfig="@xml/network_security_config"`, và Android App Links `android:autoVerify="true"` cho `https://tryvibe.vn` & `https://www.tryvibe.vn` (khớp với `/.well-known/assetlinks.json` trên Storefront).
- **Network Security Config**: `<base-config cleartextTrafficPermitted="false">` toàn cục, SPKI SHA-256 `<pin-set>` cho `tryvibe.vn` (`includeSubdomains="true"`), và `<debug-overrides>` chỉ kích hoạt trong bản debug.
- **Boot Shell & Deep Links**: Chấp nhận `tryvibe://...` và HTTPS App Links đã xác thực (`https://tryvibe.vn/...`, `https://www.tryvibe.vn/...`); chặn triệt để tên miền lạ, `http://` không mã hóa trong chế độ phát hành, `javascript:`, `data:`, `file:`, open-redirect `//evil.com`, và path traversal `..` / `%2e%2e`.
- **Git Safety**: Tuyệt đối **không commit** `.apk`, `.aab`, `.ipa`, `.keystore`, `.jks`, hoặc `local.properties` (đã được bảo vệ bởi `.gitignore` và `pnpm git:check-safe`).
