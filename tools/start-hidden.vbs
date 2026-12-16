' 115 hub hidden launcher (ascii only, do not add chinese here)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
tools = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(tools)
q = Chr(34)
sh.Environment("Process")("NO_OPEN") = "1"
sh.CurrentDirectory = root
cmd = q & "node" & q & " server.js > " & q & root & "\data\logs\server-stdout.log" & q & " 2> " & q & root & "\data\logs\server-stdout.err.log" & q
sh.Run "cmd /c " & cmd, 0, False