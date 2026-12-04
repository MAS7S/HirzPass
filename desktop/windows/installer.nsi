Unicode true
Name "HirzPass"
OutFile "HirzPass-Setup-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\Hirz"
RequestExecutionLevel user

!include "MUI2.nsh"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "HirzPass"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /oname=Hirz.exe "..\..\target\release\hirz-desktop.exe"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Hirz"
  CreateShortcut "$SMPROGRAMS\Hirz\HirzPass.lnk" "$INSTDIR\Hirz.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz" "DisplayName" "HirzPass"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\Hirz\Hirz.lnk"
  Delete "$SMPROGRAMS\Hirz\HirzPass.lnk"
  RMDir "$SMPROGRAMS\Hirz"
  Delete "$INSTDIR\Hirz.exe"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Hirz"
SectionEnd
