' 115 hub launcher: start hidden, then open the page (ASCII only)
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
tools = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(tools)
q = Chr(34)

' If the service is already listening, only open the page.
rc = sh.Run("cmd /c netstat -ano | findstr :7788 | findstr LISTENING >nul", 0, True)
If rc <> 0 Then
  sh.Environment("Process")("NO_OPEN") = "1"
  sh.CurrentDirectory = root
  cmd = q & "node" & q & " server.js > " & q & root & "\data\logs\server-stdout.log" & q & " 2> " & q & root & "\data\logs\server-stdout.err.log" & q
  sh.Run "cmd /c " & cmd, 0, False
  For i = 0 To 24
    WScript.Sleep 500
    rc = sh.Run("cmd /c netstat -ano | findstr :7788 | findstr LISTENING >nul", 0, True)
    If rc = 0 Then Exit For
  Next
End If

sh.Run "http://127.0.0.1:7788", 1, False
