' Double-click to stop the Wurdle server and disconnect Tailscale (started by
' start-wurdle.vbs / the WurdleServer scheduled task at logon). Only
' terminates the node.exe process running THIS project's server.js, so it's
' safe even if other node.exe processes (other projects) are running on this
' PC. NOTE: "tailscale down" disconnects the whole PC from the tailnet, not
' just Wurdle -- anything else you use Tailscale for here drops too until you
' start again.
' Everything restarts automatically the next time you log in, or you can
' turn it back on now by double-clicking start-wurdle.vbs.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
target = folder & "\server.js"

Set objWMIService = GetObject("winmgmts:\\.\root\cimv2")
Set colProcesses = objWMIService.ExecQuery("Select * from Win32_Process Where Name='node.exe'")

stoppedServer = False
For Each objProcess in colProcesses
    cmdLine = objProcess.CommandLine
    If Not IsNull(cmdLine) Then
        If InStr(1, cmdLine, target, 1) > 0 Then
            objProcess.Terminate(0)
            stoppedServer = True
        End If
    End If
Next

TAILSCALE = "C:\Program Files\Tailscale\tailscale.exe"
tailscaleFound = fso.FileExists(TAILSCALE)
If tailscaleFound Then
    sh.Run Chr(34) & TAILSCALE & Chr(34) & " down", 0, True
End If

If stoppedServer Then
    msg = "Wurdle server stopped."
Else
    msg = "Wurdle server wasn't running."
End If
If tailscaleFound Then
    msg = msg & vbCrLf & "Tailscale disconnected (this PC is off the tailnet now)."
Else
    msg = msg & vbCrLf & "Tailscale wasn't found -- left untouched."
End If
msg = msg & vbCrLf & vbCrLf & "Double-click start-wurdle.vbs to turn everything back on."
MsgBox msg, vbInformation, "Wurdle"
