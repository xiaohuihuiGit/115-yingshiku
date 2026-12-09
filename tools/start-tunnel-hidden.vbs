' 115 hub tunnel hidden launcher (ascii only, do not add chinese here)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
tools = fso.GetParentFolderName(WScript.ScriptFullName)
ps = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & Chr(34) & tools & "\start-tunnel.ps1" & Chr(34)
sh.Run ps, 0, False
