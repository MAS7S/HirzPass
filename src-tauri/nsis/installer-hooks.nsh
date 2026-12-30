; The pre-release desktop app ("Hirz.exe", desktop/windows/installer.nsi) lived in its own
; folder and shared the uninstall key "Hirz" with an early package of this app. Removing one
; deleted the other's Installed Apps entry and left an icon-less Start menu shortcut behind.
; These locations are defines so tests can point them at a sandbox.
!ifndef HIRZ_LEGACY_DIR
  !define HIRZ_LEGACY_DIR "$LOCALAPPDATA\Programs\Hirz"
!endif
!ifndef HIRZ_LEGACY_SHORTCUTS
  !define HIRZ_LEGACY_SHORTCUTS "$SMPROGRAMS\Hirz"
!endif
!ifndef HIRZ_LEGACY_UNINSTKEY
  !define HIRZ_LEGACY_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz"
!endif

; Removes only the files that installer created. Vault data (%LOCALAPPDATA%\Hirz) is never
; touched: the app still imports it. If the old app is running, everything stays for next time.
!macro HIRZ_REMOVE_LEGACY_APP
  StrCmp "$INSTDIR" "${HIRZ_LEGACY_DIR}" hirz_legacy_done
  IfFileExists "${HIRZ_LEGACY_DIR}\Hirz.exe" 0 hirz_legacy_done
    Delete "${HIRZ_LEGACY_DIR}\Hirz.exe"
    IfFileExists "${HIRZ_LEGACY_DIR}\Hirz.exe" hirz_legacy_done
    Delete "${HIRZ_LEGACY_DIR}\Uninstall.exe"
    RMDir "${HIRZ_LEGACY_DIR}"
    Delete "${HIRZ_LEGACY_SHORTCUTS}\Hirz.lnk"
    Delete "${HIRZ_LEGACY_SHORTCUTS}\HirzPass.lnk"
    RMDir "${HIRZ_LEGACY_SHORTCUTS}"
    Push $0
    ReadRegStr $0 HKCU "${HIRZ_LEGACY_UNINSTKEY}" "UninstallString"
    StrCmp $0 '"${HIRZ_LEGACY_DIR}\Uninstall.exe"' 0 +2
      DeleteRegKey HKCU "${HIRZ_LEGACY_UNINSTKEY}"
    Pop $0
    DetailPrint "Removed the previous Hirz desktop app."
  hirz_legacy_done:
  ClearErrors
!macroend

; When another version is installed, preselect "Do not uninstall" so an upgrade replaces the
; files in place. Tauri's default runs the old uninstaller first, which offers to delete the
; vault data and drops pinned shortcuts. Same-version installs keep Tauri's default.
!define MUI_CUSTOMFUNCTION_GUIINIT HirzPreferInPlaceUpgrade
!macro NSIS_HOOK_PREFINISHPAGE
  Function HirzPreferInPlaceUpgrade
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    StrCmp $ExistingVersion "" hirz_upgrade_done
    StrCmp $ExistingVersion "${VERSION}" hirz_upgrade_done
      StrCpy $ReinstallPageCheck 2
    hirz_upgrade_done:
    ClearErrors
  FunctionEnd
!macroend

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
  !insertmacro HIRZ_REMOVE_LEGACY_APP
  ; SHCNE_ASSOCCHANGED: make Explorer reload shortcut icons cached from older versions.
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

; Tauri's uninstaller tries to delete each shortcut once and ignores a failure. One that another
; program (Explorer, search, a virus scanner) holds open at that moment would stay for good, so
; try again for up to 10 seconds. A shortcut that starts something else is kept.
!macro HIRZ_DELETE_SHORTCUT shortcut
  ${For} $4 1 40
    ${IfNot} ${FileExists} "${shortcut}"
      ${ExitFor}
    ${EndIf}
    !insertmacro IsShortcutTarget "${shortcut}" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $3
    ${If} $3 = 1
      Delete "${shortcut}"
    ${EndIf}
    ${If} ${FileExists} "${shortcut}"
      Sleep 250
    ${EndIf}
  ${Next}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro HIRZ_DELETE_SHORTCUT "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    !insertmacro HIRZ_DELETE_SHORTCUT "$DESKTOP\${PRODUCTNAME}.lnk"
    ClearErrors
  ${EndIf}
  DeleteRegKey HKCU "Software\Google\Chrome\NativeMessagingHosts\app.hirz.vault"
  DeleteRegKey HKCU "Software\Microsoft\Edge\NativeMessagingHosts\app.hirz.vault"
  Delete "$INSTDIR\hirz-native-host.json"
!macroend
