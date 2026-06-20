' Launches the Wurdle server with no visible console window.
' Used by the "WurdleServer" scheduled task to start the server at logon.
' To stop it: end "node.exe" in Task Manager, or disable the WurdleServer task.
' Self-locating: runs server.js from this script's own folder, so it works
' wherever the project lives (no hardcoded path).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "node server.js", 0, False
