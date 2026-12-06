Option Explicit
' tools/open-review.ps1 starts these procedures with ScriptStart, the documented OLE route to a script.
' CmdExecuteSync cannot call user commands and can return 1 after DIAdem shows an error, so the
' launcher trusts only the DrsLaunchResult text that DrsLaunchOpen writes.

Sub DrsLaunchInit()
  If Not ItemInfoGet("DrsLaunchTdms") Then Call GlobalDim("DrsLaunchTdms")
  If Not ItemInfoGet("DrsLaunchResult") Then Call GlobalDim("DrsLaunchResult")
End Sub

Sub DrsLaunchOpen()
  Dim fso, folder, library
  Set fso = CreateObject("Scripting.FileSystemObject")
  folder = CurrentScriptPath
  If LCase(Right(folder, 4)) = ".vbs" Then folder = fso.GetParentFolderName(folder)
  library = fso.BuildPath(folder, "review.vbs")
  On Error Resume Next
  ' Registration keeps DrsCursorChanged and DrsTimeCursorSteps available after this script ends.
  If Not ScriptCmdIsLoaded(library) Then Call ScriptCmdAdd(library, "temporary")
  If Err.Number = 0 Then Call DrsOpenReview(DrsLaunchTdms)
  If Err.Number = 0 Then
    DrsLaunchResult = "opened"
  Else
    DrsLaunchResult = "error: " & Err.Description
  End If
End Sub
