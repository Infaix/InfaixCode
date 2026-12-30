; The Windows installer of InfaixCode. scripts/release/package.mjs builds it and passes the names in capitals.
; It installs for the current user, so it needs no administrator. It never touches your data in ~\.infaix or ~\InfaixCode.
;
;   InfaixCode-Setup-x.y.z.exe /S            no questions asked; exit code 0 means installed
;   ... /OPEN                                open the app afterwards, also when it could not be installed
;   ... /UPDATE                              write what went wrong to failed.txt beside this file
;   ... /D=C:\another folder                 always last, and without quotes
;
;   uninstall.exe /YES                       the app has asked already, so start right away
;
; An update puts the new version beside the old one and then swaps two folder names. Until the second name is changed
; the old version is whole, and it goes back when anything fails.

Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include x64.nsh
!include WinVer.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include Sections.nsh

!ifndef APP_ID
  !define APP_ID "InfaixCode"
!endif
; Says that a folder is ours, also when the very first install was cut off.
!define MARK "infaixcode-setup.txt"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"
!define APP_KEY "Software\${APP_ID}"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define RUN_ONCE "Software\Microsoft\Windows\CurrentVersion\RunOnce"
; By its whole address: Windows would first take a powershell.exe that lies beside this file, in Downloads for instance.
!define POWERSHELL "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
!define LOG_DIR "$LOCALAPPDATA\${APP_ID}\logs"

Name "InfaixCode"
BrandingText "InfaixCode ${VERSION}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${APP_ID}"
InstallDirRegKey HKCU "${APP_KEY}" "InstallDir"
RequestExecutionLevel user
ManifestDPIAware true
ManifestSupportedOS Win10
!ifdef QUICK
  ; For scripts/release/try-installer.mjs: no compressing, and short waits.
  SetCompress off
  !define TRIES 6
!else
  SetCompressor /SOLID lzma
  !define TRIES 120
!endif
; Files get the time they are installed, not the time they were built.
SetDateSave off
ShowInstDetails nevershow
ShowUninstDetails nevershow

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "InfaixCode"
VIAddVersionKey /LANG=1033 "FileDescription" "InfaixCode Setup"
VIAddVersionKey /LANG=1033 "CompanyName" "Infaix"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Infaix"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"

!ifdef SIGN
  !uninstfinalize '${SIGN} "%1"' = 0
!endif

Var Installed     ; version that is there already, or empty
Var Open          ; 1: open the app at the end
Var Update        ; 1: the updater started this, and reads failed.txt
Var Mine          ; 1: the folder is ours to clean up
Var Swapped       ; 1: the old version has moved aside

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_COMPONENTSPAGE_SMALLDESC
!define MUI_WELCOMEPAGE_TEXT "This installs InfaixCode ${VERSION} for you. It needs no administrator rights.$\r$\n$\r$\nYour chats, settings and keys from an earlier version are kept."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open InfaixCode"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenApp
!define MUI_UNCONFIRMPAGE_TEXT_TOP "This removes the InfaixCode programs and shortcuts. Your chats, settings and keys stay in $PROFILE\.infaix and $PROFILE\InfaixCode. Delete those two folders yourself if you do not want them any more."

!insertmacro MUI_PAGE_WELCOME
!ifdef LICENSE_FILE
  !insertmacro MUI_PAGE_LICENSE "${LICENSE_FILE}"
!endif
!insertmacro MUI_PAGE_COMPONENTS
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckFolder
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!define MUI_PAGE_CUSTOMFUNCTION_PRE un.AskedAlready
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; --- small helpers, for the installer and the uninstaller ---

!macro LOG_FUNCTION UN
  Function ${UN}WriteLog
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9
    CreateDirectory "${LOG_DIR}"
    ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
    ClearErrors
    FileOpen $8 "${LOG_DIR}\install.log" a
    ${IfNot} ${Errors}
      FileSeek $8 0 END
      FileWriteUTF16LE /BOM $8 "$3-$2-$1 $5:$6:$7 $0$\r$\n"
      FileClose $8
    ${EndIf}
    ClearErrors
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd
!macroend
!insertmacro LOG_FUNCTION ""
!insertmacro LOG_FUNCTION "un."
!macro LOG TEXT
  Push "${TEXT}"
  Call WriteLog
!macroend
!macro UNLOG TEXT
  Push "${TEXT}"
  Call un.WriteLog
!macroend

; Sets the error flag while a program in our folder runs. Windows renames a folder with a running program in it without a
; word, so that alone would not show it. Nobody can open a running program for writing.
!macro USED_FUNCTION UN
  Function ${UN}ProgramsUsed
    Push $0
    Push $1
    StrCpy $1 0
    !insertmacro USED_ONE "InfaixCode.exe"
    !insertmacro USED_ONE "infaix.exe"
    !insertmacro USED_ONE "runtime\node.exe"
    ClearErrors
    ${If} $1 == 1
      SetErrors
    ${EndIf}
    Pop $1
    Pop $0
  FunctionEnd
!macroend
!macro USED_ONE NAME
  ${If} ${FileExists} "$INSTDIR\app\${NAME}"
    ClearErrors
    FileOpen $0 "$INSTDIR\app\${NAME}" a
    ${If} ${Errors}
      StrCpy $1 1
    ${Else}
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend
!insertmacro USED_FUNCTION ""
!insertmacro USED_FUNCTION "un."

; Puts the old version back. Sets the error flag when that does not work, and then nothing may be deleted.
Function RestoreOld
  Push $0
  StrCpy $0 0
  again:
  ClearErrors
  Rename "$INSTDIR\app.old" "$INSTDIR\app"
  ${If} ${Errors}
    IntOp $0 $0 + 1
    ${If} $0 < ${TRIES}
      Sleep 500
      Goto again
    ${EndIf}
    Pop $0
    SetErrors
    Return
  ${EndIf}
  Pop $0
  ClearErrors
FunctionEnd

; Stops the setup. In a silent update the app reads failed.txt and tells the user.
Function Fail
  Exch $0
  !insertmacro LOG "failed: $0"
  ${If} $Swapped == 1
  ${AndIfNot} ${FileExists} "$INSTDIR\app\release.json"
    Call RestoreOld
    ${If} ${Errors}
      !insertmacro LOG "the old version is still in app.old; the next sign-in or setup puts it back"
    ${Else}
      !insertmacro LOG "the old version is back"
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\app\release.json"
    DeleteRegValue HKCU "${RUN_ONCE}" "${APP_ID}Repair"
  ${EndIf}
  SetOutPath "$TEMP"
  ${If} $Mine == 1
    RMDir /r "$INSTDIR\app.new"
  ${EndIf}
  ${If} $Update == 1
    ClearErrors
    FileOpen $1 "$EXEDIR\failed.txt" w
    ${IfNot} ${Errors}
      FileWrite $1 "$0"
      FileClose $1
    ${EndIf}
  ${EndIf}
  ${If} ${Silent}
    ${If} $Open == 1
    ${AndIf} ${FileExists} "$INSTDIR\app\InfaixCode.exe"
      Call OpenApp
    ${EndIf}
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "InfaixCode was not installed. $0$\r$\n$\r$\nDetails are in ${LOG_DIR}\install.log"
  ${EndIf}
  SetErrorLevel 2
  Quit
FunctionEnd
!macro FAIL TEXT
  Push "${TEXT}"
  Call Fail
!macroend

Function OpenApp
  ; Not from the program folder: that would keep it in use, and the app would take it for a project.
  SetOutPath "$PROFILE"
  Exec '"$INSTDIR\app\InfaixCode.exe"'
FunctionEnd

; A folder of somebody else is never filled or emptied.
Function IsOurs
  StrCpy $0 1
  ${If} ${FileExists} "$INSTDIR\app\release.json"
  ${OrIf} ${FileExists} "$INSTDIR\app.old\release.json"
  ${OrIf} ${FileExists} "$INSTDIR\${MARK}"
    Return
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\*.*"
    ${DirState} "$INSTDIR" $1
    ${If} $1 == 1
      StrCpy $0 0
    ${EndIf}
  ${EndIf}
FunctionEnd

Function CheckFolder
  Call IsOurs
  ${If} $0 == 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "There are other files in $INSTDIR. Choose an empty folder or a new one."
    Abort
  ${EndIf}
FunctionEnd

Section "InfaixCode" SecApp
  SectionIn RO
  !insertmacro LOG "installing ${VERSION} to $INSTDIR, there now: $Installed"
  Call IsOurs
  ${If} $0 == 0
    !insertmacro FAIL "There are other files in $INSTDIR."
  ${EndIf}
  StrCpy $Mine 1
  SetOutPath "$INSTDIR"
  FileOpen $1 "$INSTDIR\${MARK}" w
  ${IfNot} ${Errors}
    FileWrite $1 "The InfaixCode setup made this folder. An update replaces the folder app in it."
    FileClose $1
  ${EndIf}

  ; An update that was cut off between the two names: the old version goes back first.
  ${IfNot} ${FileExists} "$INSTDIR\app\release.json"
  ${AndIf} ${FileExists} "$INSTDIR\app.old\release.json"
    RMDir /r "$INSTDIR\app"
    Call RestoreOld
    ${If} ${Errors}
      !insertmacro FAIL "An earlier update was cut off, and its old version could not be put back. Restart Windows, then try again."
    ${EndIf}
    !insertmacro LOG "an update was cut off earlier; its old version is back"
  ${EndIf}

  RMDir /r "$INSTDIR\app.new"
  RMDir /r "$INSTDIR\app.old"
  ClearErrors
  SetOutPath "$INSTDIR\app.new"
  File /r "${STAGE}\*.*"
  ${If} ${Errors}
    !insertmacro FAIL "The files could not be written to $INSTDIR. The disk may be full or protected."
  ${EndIf}
  SetOutPath "$INSTDIR"

  ; Does it run here at all? A virus scanner or a policy may forbid it, and then the old version should stay.
  nsExec::Exec '"$INSTDIR\app.new\runtime\node.exe" "$INSTDIR\app.new\apps\updater\src\main.ts" release "$INSTDIR\app.new"'
  Pop $1
  ${If} $1 != 0
    !insertmacro FAIL "The new version does not run on this computer (code $1). A virus scanner may have stopped it."
  ${EndIf}

  ${If} ${FileExists} "$INSTDIR\app\release.json"
    engine:
    nsExec::Exec '"$INSTDIR\app.new\runtime\node.exe" "$INSTDIR\app.new\apps\updater\src\main.ts" release "$INSTDIR\app" --backup'
    Pop $1
    ${If} $1 == 3
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "An agent is still working in InfaixCode. Stop it or let it finish, then press Retry." /SD IDCANCEL IDRETRY engine
      !insertmacro FAIL "An agent was still working."
    ${ElseIf} $1 != 0
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "The InfaixCode engine did not stop. Close InfaixCode, then press Retry." /SD IDCANCEL IDRETRY engine
      !insertmacro FAIL "The InfaixCode engine did not stop (code $1)."
    ${EndIf}

    ; Should the power go in the next moment, Windows runs this once more at the next sign-in.
    WriteRegStr HKCU "${RUN_ONCE}" "${APP_ID}Repair" '"$EXEPATH" /S'
    StrCpy $2 0
    swap:
    Call ProgramsUsed
    ${IfNot} ${Errors}
      Rename "$INSTDIR\app" "$INSTDIR\app.old"
    ${Else}
      SetErrors ; looking at it took it away
    ${EndIf}
    ${If} ${Errors}
      ; The app closes itself in an update. Give it time.
      IntOp $2 $2 + 1
      ${If} $2 < ${TRIES}
        Sleep 500
        Goto swap
      ${EndIf}
      IntOp $2 $2 - 6
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "InfaixCode is still open. Close its windows and every terminal that runs infaix, then press Retry." /SD IDCANCEL IDRETRY swap
      !insertmacro FAIL "InfaixCode was still open, or a terminal still ran infaix."
    ${EndIf}
    StrCpy $Swapped 1
  ${EndIf}

  StrCpy $2 0
  place:
  ClearErrors
  Rename "$INSTDIR\app.new" "$INSTDIR\app"
  ${If} ${Errors}
    ; Virus scanners look into new files for a moment.
    IntOp $2 $2 + 1
    ${If} $2 < 40
      Sleep 500
      Goto place
    ${EndIf}
    !insertmacro FAIL "The new version could not be put in place. A virus scanner may be holding it."
  ${EndIf}
  StrCpy $Swapped 0
  DeleteRegValue HKCU "${RUN_ONCE}" "${APP_ID}Repair"
  RMDir /r "$INSTDIR\app.old"

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${APP_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${APP_KEY}" "Version" "${VERSION}"
  ${GetSize} "$INSTDIR" "/S=0K" $1 $2 $3
  IntFmt $1 "0x%08X" $1
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "InfaixCode"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\app\InfaixCode.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Infaix"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "URLInfoAbout" "https://github.com/Infaix/InfaixCode"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" "$1"
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1

  ; Shortcuts start in the folder that is set here.
  SetOutPath "$PROFILE"
  CreateShortcut "$SMPROGRAMS\${APP_ID}.lnk" "$INSTDIR\app\InfaixCode.exe"
SectionEnd

Section "Shortcut on the desktop" SecDesktop
  SetOutPath "$PROFILE"
  CreateShortcut "$DESKTOP\${APP_ID}.lnk" "$INSTDIR\app\InfaixCode.exe"
SectionEnd

Section /o "Command line app (infaix)" SecPath
  nsExec::Exec '"${POWERSHELL}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\app\packaging\windows\path.ps1" add "$INSTDIR\app"'
  Pop $1
  ${If} $1 == 0
    WriteRegStr HKCU "${APP_KEY}" "InPath" "1"
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=3000
  ${Else}
    !insertmacro LOG "the PATH was not changed (code $1)"
    MessageBox MB_OK|MB_ICONEXCLAMATION "InfaixCode is installed, but the infaix command could not be added to your PATH." /SD IDOK
  ${EndIf}
SectionEnd

; Last, so everything is in place when the app opens.
Section "-done"
  WriteRegStr HKCU "${APP_KEY}" "Desktop" "0"
  ${If} ${SectionIsSelected} ${SecDesktop}
    WriteRegStr HKCU "${APP_KEY}" "Desktop" "1"
  ${EndIf}
  !insertmacro LOG "installed ${VERSION}"
  ${If} ${Silent}
  ${AndIf} $Open == 1
    Call OpenApp
  ${EndIf}
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecApp} "The desktop app, the command line app and everything they need."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "InfaixCode is in the Start menu either way."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecPath} "Type infaix in any terminal. It uses the same chats, keys, skills and settings as the desktop app. Adds one folder to your own PATH."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function .onInit
  SetShellVarContext current
  StrCpy $Open 0
  StrCpy $Swapped 0
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "/OPEN" $2
  ${IfNot} ${Errors}
    StrCpy $Open 1
  ${EndIf}
  ClearErrors
  ${GetOptions} $1 "/UPDATE" $2
  ${IfNot} ${Errors}
    StrCpy $Update 1
  ${EndIf}

  ${IfNot} ${RunningX64}
    !insertmacro FAIL "It needs a 64-bit Windows."
  ${EndIf}
  ${IfNot} ${AtLeastBuild} ${MIN_BUILD}
    !insertmacro FAIL "It needs Windows 10 version 1903 or newer."
  ${EndIf}

  System::Call 'kernel32::CreateMutex(p 0, i 0, t "${APP_ID}Setup") p .r1 ?e'
  Pop $0
  ${If} $0 != 0
    ; Not through Fail: the other setup is still using its folder.
    ${If} $Update == 1
      ; The app has closed for this and has to be able to say why nothing happened.
      ClearErrors
      FileOpen $1 "$EXEDIR\failed.txt" w
      ${IfNot} ${Errors}
        FileWrite $1 "Another InfaixCode setup was open."
        FileClose $1
      ${EndIf}
    ${EndIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "The InfaixCode setup is already open." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}

  ReadRegStr $Installed HKCU "${APP_KEY}" "Version"
  ${If} $Installed != ""
    ${VersionCompare} "$Installed" "${VERSION}" $0
    ${If} $0 == 1
    ${AndIf} ${FileExists} "$INSTDIR\app\release.json"
      !insertmacro FAIL "InfaixCode $Installed is installed, which is newer than ${VERSION}. Its data may not open in an older version. Remove it first if you really want to go back."
    ${EndIf}
    ; What was chosen last time.
    ReadRegStr $0 HKCU "${APP_KEY}" "Desktop"
    ${If} $0 == "0"
      !insertmacro UnselectSection ${SecDesktop}
    ${EndIf}
    ReadRegStr $0 HKCU "${APP_KEY}" "InPath"
    ${If} $0 == "1"
      !insertmacro SelectSection ${SecPath}
    ${EndIf}
  ${ElseIfNot} ${Silent}
    ; Suggested the first time. An install without questions leaves your PATH alone.
    !insertmacro SelectSection ${SecPath}
  ${EndIf}
FunctionEnd

Function un.onInit
  SetShellVarContext current
  ${IfNot} ${FileExists} "$INSTDIR\app\release.json"
  ${AndIfNot} ${FileExists} "$INSTDIR\app.old\release.json"
    MessageBox MB_OK|MB_ICONSTOP "InfaixCode is not in $INSTDIR." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

Function un.AskedAlready
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/YES" $1
  ${IfNot} ${Errors}
    Abort ; skips this page
  ${EndIf}
FunctionEnd

; A desktop in OneDrive is held for a moment while it is being copied to the cloud.
Function un.DeleteShortcut
  Exch $0
  Push $1
  StrCpy $1 0
  again:
  Delete "$0"
  ${If} ${FileExists} "$0"
    IntOp $1 $1 + 1
    ${If} $1 < 30
      Sleep 500
      Goto again
    ${EndIf}
    !insertmacro UNLOG "this shortcut could not be removed: $0"
  ${EndIf}
  ClearErrors
  Pop $1
  Pop $0
FunctionEnd

Section "Uninstall"
  !insertmacro UNLOG "removing from $INSTDIR"
  SetOutPath "$TEMP"
  ${If} ${FileExists} "$INSTDIR\app\release.json"
    engine:
    nsExec::Exec '"$INSTDIR\app\runtime\node.exe" "$INSTDIR\app\apps\updater\src\main.ts" release "$INSTDIR\app"'
    Pop $1
    ${If} $1 == 3
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "An agent is still working in InfaixCode. Stop it or let it finish, then press Retry." /SD IDCANCEL IDRETRY engine
      !insertmacro UNLOG "stopped: an agent was still working"
      SetErrorLevel 3
      Quit
    ${EndIf}
    ; Moving it first shows whether anything is still in use, before a single file is gone.
    RMDir /r "$INSTDIR\app.old"
    StrCpy $2 0
    move:
    Call un.ProgramsUsed
    ${IfNot} ${Errors}
      Rename "$INSTDIR\app" "$INSTDIR\app.old"
    ${Else}
      SetErrors ; looking at it took it away
    ${EndIf}
    ${If} ${Errors}
      IntOp $2 $2 + 1
      ${If} $2 < 20
        Sleep 500
        Goto move
      ${EndIf}
      StrCpy $2 10
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "InfaixCode is still open. Close its windows and every terminal that runs infaix, then press Retry." /SD IDCANCEL IDRETRY move
      !insertmacro UNLOG "stopped: InfaixCode was still open"
      SetErrorLevel 3
      Quit
    ${EndIf}
  ${EndIf}

  ReadRegStr $0 HKCU "${APP_KEY}" "InPath"
  ${If} $0 == "1"
    nsExec::Exec '"${POWERSHELL}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\app.old\packaging\windows\path.ps1" remove "$INSTDIR\app"'
    Pop $1
    ${If} $1 != 0
      !insertmacro UNLOG "the PATH still names $INSTDIR\app (code $1)"
    ${EndIf}
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=3000
  ${EndIf}
  Push "$SMPROGRAMS\${APP_ID}.lnk"
  Call un.DeleteShortcut
  Push "$DESKTOP\${APP_ID}.lnk"
  Call un.DeleteShortcut

  ; Only folders this setup makes, by name. Anything else in there stays, and then the folder does too.
  RMDir /r "$INSTDIR\app.old"
  RMDir /r "$INSTDIR\app.new"
  Delete "$INSTDIR\${MARK}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  DeleteRegKey HKCU "${APP_KEY}"
  DeleteRegValue HKCU "${RUN_ONCE}" "${APP_ID}Repair"
  ; Dictation that starts with Windows, when the entry starts the copy that was just removed. Not another copy's.
  ReadRegStr $0 HKCU "${RUN_KEY}" "InfaixCodeDictation"
  StrCpy $1 '"$INSTDIR\'
  StrLen $2 $1
  StrCpy $0 $0 $2
  StrCmp $0 $1 0 +2
    DeleteRegValue HKCU "${RUN_KEY}" "InfaixCodeDictation"
  !insertmacro UNLOG "removed"
SectionEnd
