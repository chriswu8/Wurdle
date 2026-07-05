' Reconnects Tailscale and launches the Wurdle server, with no visible
' console window. Used by the "WurdleServer" scheduled task to start
' everything at logon. To stop it: double-click "Stop Wurdle.vbs", or end
' "node.exe" in Task Manager.
' Self-locating: runs server.js from this script's own folder, so it works
' wherever the project lives (no hardcoded path). Launched with server.js's
' full path (not a relative "node server.js") so Stop Wurdle.vbs can find
' this exact process without touching unrelated node.exe processes.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = folder

TAILSCALE = "C:\Program Files\Tailscale\tailscale.exe"
If fso.FileExists(TAILSCALE) Then
    sh.Run Chr(34) & TAILSCALE & Chr(34) & " up", 0, True
End If

sh.Run "node " & Chr(34) & folder & "\server.js" & Chr(34), 0, False
