# ==============================================================================
# TryVibe Atelier — R8 / ProGuard Hardening Rules (Capacitor 7 + AndroidX)
# ==============================================================================

# Preserve stack trace line numbers while anonymizing source filenames
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# TryVibe MainActivity entry point
-keep class vn.tryvibe.atelier.MainActivity { *; }

# Capacitor Core, Bridge & Official Plugins (invoked reflectively by Capacitor runtime)
-keep class com.getcapacitor.** { *; }
-keep class com.capacitorjs.plugins.** { *; }
-keep class * extends com.getcapacitor.Plugin { *; }
-keep class * extends com.getcapacitor.BridgeActivity { *; }

-keepclasseswithmembers class * {
    @com.getcapacitor.annotation.CapacitorPlugin <fields>;
    @com.getcapacitor.annotation.CapacitorPlugin <methods>;
}

-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
}

# Android WebView JavaScript Bridge interfaces
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Cordova compatibility bridge bundled by Capacitor
-keep class org.apache.cordova.** { *; }
-dontwarn org.apache.cordova.**

# AndroidX WebKit, Core SplashScreen & FileProvider
-keep class androidx.webkit.** { *; }
-keep class androidx.core.splashscreen.** { *; }
-keep class androidx.core.content.FileProvider { *; }
-dontwarn androidx.webkit.**
