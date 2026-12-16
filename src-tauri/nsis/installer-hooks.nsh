!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$INSTDIR\hirz-native-host.exe" 0 +10
    FileOpen $0 "$INSTDIR\hirz-native-host.json" w
    FileWrite $0 "{$\r$\n"
    FileWrite $0 '  "name": "app.hirz.vault",$\r$\n'
    FileWrite $0 '  "description": "HirzPass Native Messaging Host",$\r$\n'
    FileWrite $0 '  "path": "$INSTDIR\\hirz-native-host.exe",$\r$\n'
    FileWrite $0 '  "type": "stdio",$\r$\n'
    FileWrite $0 '  "allowed_origins": ["chrome-extension://hirzpass/"]$\r$\n'
    FileWrite $0 "}$\r$\n"
    FileClose $0
    WriteRegStr HKCU "Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault" "" "$INSTDIR\hirz-native-host.json"
    WriteRegStr HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault" "" "$INSTDIR\hirz-native-host.json"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault"
  Delete "$INSTDIR\hirz-native-host.json"
!macroend
