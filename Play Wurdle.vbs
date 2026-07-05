' Double-click to open Wurdle in your default browser.
' Resolves the server URL the same way mobile/prepare-www.js does (see the
' README's Configuration section): WURDLE_SERVER_URL env var first, else
' mobile/server-url.txt. Nothing is hardcoded here, so this file is safe to
' commit/share as-is.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)

url = sh.ExpandEnvironmentStrings("%WURDLE_SERVER_URL%")
If url = "%WURDLE_SERVER_URL%" Then url = ""

If Trim(url) = "" Then
    url = ""
    urlFile = folder & "\mobile\server-url.txt"
    If fso.FileExists(urlFile) Then
        Set f = fso.OpenTextFile(urlFile, 1)
        If Not f.AtEndOfStream Then url = Trim(f.ReadLine)
        f.Close
    End If
End If

If Trim(url) = "" Then
    MsgBox "No server URL configured." & vbCrLf & vbCrLf & _
        "Set the WURDLE_SERVER_URL environment variable, or put your " & _
        "server's URL on one line in mobile\server-url.txt, then try again." & _
        vbCrLf & vbCrLf & "See the README's Configuration section for details.", _
        vbExclamation, "Wurdle"
Else
    sh.Run url, 1, False
End If
