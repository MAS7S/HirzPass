!macro NSIS_HOOK_POSTINSTALL
  ; `hirz-native-host.exe --register` exit codes (crates/hirz-native-host/src/registration.rs):
  ;   0 = registered, or pending until a valid extension ID is known (clean outcome)
  ;   1 = registration failed, 2 = invalid arguments; anything else is treated as a failure.
  ; The host is a GUI-subsystem exe, so its stderr is not visible here; details are in
  ; $LOCALAPPDATA\app.hirz.vault\native-host\registration-status.json.
  IfFileExists "$INSTDIR\hirz-native-host.exe" 0 hirz_nm_done
    Push $0
    ClearErrors
    ExecWait '"$INSTDIR\hirz-native-host.exe" --register --legacy-manifest "$INSTDIR\hirz-native-host.json"' $0
    IfErrors hirz_nm_not_started
    StrCmp $0 "0" hirz_nm_ok
    StrCmp $0 "2" hirz_nm_bad_arguments
    DetailPrint "HirzPass browser integration registration failed (exit code $0)."
    MessageBox MB_ICONSTOP|MB_OK "HirzPass could not register its browser integration (exit code $0).$\r$\n$\r$\nDetails: $LOCALAPPDATA\app.hirz.vault\native-host\registration-status.json" /SD IDOK
    Pop $0
    Abort "HirzPass browser integration registration failed. See registration-status.json."
  hirz_nm_bad_arguments:
    DetailPrint "HirzPass browser integration registration rejected the installer arguments (exit code 2)."
    MessageBox MB_ICONSTOP|MB_OK "HirzPass could not register its browser integration: the installer passed invalid arguments (exit code 2).$\r$\n$\r$\nDetails: $LOCALAPPDATA\app.hirz.vault\native-host\registration-status.json" /SD IDOK
    Pop $0
    Abort "HirzPass browser integration registration failed (invalid arguments). See registration-status.json."
  hirz_nm_not_started:
    DetailPrint "HirzPass browser integration registration could not be started."
    MessageBox MB_ICONSTOP|MB_OK "HirzPass could not start $INSTDIR\hirz-native-host.exe to register its browser integration.$\r$\n$\r$\nDetails: $LOCALAPPDATA\app.hirz.vault\native-host\registration-status.json" /SD IDOK
    Pop $0
    Abort "HirzPass browser integration registration could not be started. See registration-status.json."
  hirz_nm_ok:
    DetailPrint "HirzPass browser integration registered (or pending until the extension ID is known)."
    Pop $0
  hirz_nm_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault"
  Delete "$INSTDIR\hirz-native-host.json"
!macroend
