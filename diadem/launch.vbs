Option Explicit
' tools/open-review.ps1 starts these procedures with ScriptStart, the documented OLE route to a script.
' CmdExecuteSync cannot call user commands and can return 1 after DIAdem shows an error, so the
' launcher trusts only the DrsLaunchResult text that DrsLaunchOpen writes. DrsLaunchFresh is "1" only when the
' launcher started this DIAdem itself and it is the only DIAdem; its Data Portal then holds only what DIAdem loaded at startup.

Sub DrsLaunchInit()
  If Not ItemInfoGet("DrsLaunchTdms") Then Call GlobalDim("DrsLaunchTdms")
  If Not ItemInfoGet("DrsLaunchFresh") Then Call GlobalDim("DrsLaunchFresh")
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
  ' E5 and P7 (report.vbs) are the review's context menu commands too, and a native driver can call them.
  library = fso.BuildPath(folder, "report.vbs")
  If Err.Number = 0 Then
    If Not ScriptCmdIsLoaded(library) Then Call ScriptCmdAdd(library, "temporary")
  End If
  ' A DIAdem that the launcher started can load example data at startup; no user data is in it yet.
  If Err.Number = 0 And CStr(DrsLaunchFresh) = "1" Then Call Data.Root.Clear()
  ' Station markers (P4) run tools/station-marker.mjs beside this folder.
  If Err.Number = 0 Then Call DrsReviewSetTools(fso.BuildPath(fso.GetParentFolderName(folder), "tools"))
  If Err.Number = 0 Then Call DrsOpenReview(DrsLaunchTdms)
  If Err.Number = 0 Then
    DrsLaunchResult = "opened"
  Else
    DrsLaunchResult = "error: " & Err.Description
  End If
End Sub

Sub DrsLaunchOpenRequirements()
  Dim fso, folder, library
  Set fso = CreateObject("Scripting.FileSystemObject")
  folder = CurrentScriptPath
  If LCase(Right(folder, 4)) = ".vbs" Then folder = fso.GetParentFolderName(folder)
  library = fso.BuildPath(folder, "requirements.vbs")
  On Error Resume Next
  If Not ScriptCmdIsLoaded(library) Then Call ScriptCmdAdd(library, "temporary")
  If Err.Number = 0 And CStr(DrsLaunchFresh) = "1" Then Call Data.Root.Clear()
  If Err.Number = 0 Then Call DrsOpenRequirements(DrsLaunchTdms)
  If Err.Number = 0 Then
    DrsLaunchResult = "opened"
  Else
    DrsLaunchResult = "error: " & Err.Description
  End If
End Sub
