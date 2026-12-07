# Capacitor dispatches JS methods and activity/permission results by annotation.
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault
-keep @interface com.getcapacitor.annotation.** { *; }
-keep @interface com.getcapacitor.PluginMethod { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * extends com.getcapacitor.Plugin {
    public <init>();
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
}

# Android generates keep rules for components in the manifest. These names are
# also used by system settings, Credential Manager or the Shizuku process.
-keep,allowoptimization class app.hirz.vault.HirzAutofillService { public <init>(); }
-keep,allowoptimization class app.hirz.vault.SiteCredentialService { public <init>(); }
-keep,allowoptimization class app.hirz.vault.KeyboardPermissionService { public <init>(); }
-keep,allowoptimization class app.hirz.vault.HirzKeyboardSettingsActivity { public <init>(); }
-keepclasseswithmembernames,includedescriptorclasses class * { native <methods>; }

# Strip Android Log calls from release builds.
-assumenosideeffects class android.util.Log {
    public static boolean isLoggable(java.lang.String, int) return false;
    public static int v(...);
    public static int d(...);
    public static int i(...);
    public static int w(...);
    public static int e(...);
    public static int wtf(...);
    public static int println(...);
}

# Preserve WebView @JavascriptInterface and Shizuku AIDL IPC stubs.
-keepattributes JavascriptInterface
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class app.hirz.vault.IKeyboardPermission { *; }
-keep class app.hirz.vault.IKeyboardPermission$** { *; }
