!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$INSTDIR\hirz-native-host.exe" 0 +2
    ExecWait '"$INSTDIR\hirz-native-host.exe" --register --legacy-manifest "$INSTDIR\hirz-native-host.json"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault"
  Delete "$INSTDIR\hirz-native-host.json"
!macroend
