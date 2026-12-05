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
