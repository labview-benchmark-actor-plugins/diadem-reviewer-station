Option Explicit
' The E7 agent's DIAdem driver (FC-LAYOUT slice C, #55) reaches the open DRS Review only through this script:
' tools/diadem-agent.ps1 starts its procedures with ScriptStart over DIAdem.ToCommand, the documented route that
' tools/open-review.ps1 uses (DRS-REQ-018), and passes each command in the global variables DrsAgentInit declares.
' Every step, cursor move and station marker edit is the review's own user command in diadem/review.vbs, which
' diadem/launch.vbs registered; nothing here writes a file. The REPORT operations call diadem/report.vbs's own
' DrsReportCursor and DrsReportClip (slice B1), which launch.vbs also registered; their result is the published PDF,
' its page count and milliseconds, tab-separated, and their "[DRS-REPORT:<code>]" refusals keep B1's code and message.
' CmdExecuteSync can return 1 after DIAdem shows an error, so DrsAgentRun traps every error and the caller trusts only
' DrsAgentOut:
'
'   none                     no DRS Review is open in this DIAdem
'   error <TAB> code <TAB> message as UTF-16 hex
'   ok <TAB> readout fields (DrsAgentReadout) <TAB> result as UTF-16 hex
'
' DrsAgentOutX0 is the cursor before the command and DrsAgentOutX after it, as doubles. Text arrives as UTF-16 hex.

Sub DrsAgentInit()
  Dim name
  For Each name In Array("DrsAgentOp", "DrsAgentTdms", "DrsAgentDirection", "DrsAgentX", "DrsAgentNumber", _
                         "DrsAgentHasNumber", "DrsAgentText", "DrsAgentHasText", "DrsAgentOut", "DrsAgentOutX", "DrsAgentOutX0")
    If Not ItemInfoGet(name) Then Call GlobalDim(name)
  Next
End Sub

Sub DrsAgentRun()
  Dim outcome, number, description, start, finish
  DrsAgentOut = "error" & vbTab & "diadem-failed" & vbTab
  DrsAgentOutX = Empty
  DrsAgentOutX0 = Empty
  If Not DrsAgentReviewLoaded() Then
    DrsAgentOut = "none"
    Exit Sub
  End If
  On Error Resume Next
  outcome = DrsAgentDo()
  number = Err.Number
  description = Err.Description
  On Error GoTo 0
  ' A report refusal crosses a registered user command, and DIAdem puts its own words before the error's text there
  ' ("Incorrect instruction or user command. In <...> (line: 4, column: 25): "), so its marker is found anywhere and
  ' DIAdem's words are dropped.
  start = InStr(1, description, "[DRS-REPORT:", vbBinaryCompare)
  finish = 0
  If start > 0 Then finish = InStr(start, description, "]", vbBinaryCompare)
  If number = 0 Then
    DrsAgentOut = outcome
  ' DrsAgentRefuse raises this in the bridge itself, never across a user command, so it is always first.
  ElseIf Left(description, 11) = "[DRS-AGENT:" And InStr(description, "]") > 12 Then
    DrsAgentOut = "error" & vbTab & Mid(description, 12, InStr(description, "]") - 12) & vbTab & _
      DrsAgentHex(LTrim(Mid(description, InStr(description, "]") + 1)))
  ElseIf start > 0 And finish > start + 12 Then
    DrsAgentOut = "error" & vbTab & Mid(description, start + 12, finish - start - 12) & vbTab & _
      DrsAgentHex(LTrim(Mid(description, finish + 1)))
  Else
    DrsAgentOut = "error" & vbTab & "diadem-failed" & vbTab & DrsAgentHex(description)
  End If
End Sub

Sub DrsAgentRefuse(code, message)
  Err.Raise vbObjectError + 1516, "DRS Agent", "[DRS-AGENT:" & code & "] " & message
End Sub

' Whether diadem/launch.vbs registered review.vbs in this DIAdem, whose script-level variables are then DIAdem global
' variables. Measured on DIAdem 2026: from a ScriptStart'ed script, ScriptCmdIsLoaded of review.vbs's full path is False
' and GetRef of its procedures fails while it is registered, but ItemInfoGet finds its variables.
Function DrsAgentReviewLoaded()
  DrsAgentReviewLoaded = ItemInfoGet("DrsReviewTdms")
End Function

Function DrsAgentDo()
  Dim sheet, op, result, a, b
  DrsAgentDo = "none"
  If IsEmpty(DrsReviewTdms) Then Exit Function
  Set sheet = View.ActiveSheet
  If Not DrsIsReviewSheet(sheet) Then Call DrsAgentRefuse("not-review-layout", "Activate the DRS Review sheet.")
  DrsAgentOutX0 = sheet.Cursor.X1
  op = "" & DrsAgentOp
  ' Only the review of the agent's run is driven: an edit never reaches another run's station markers.
  If op <> "readout" Then
    If StrComp("" & DrsReviewTdms, DrsAgentUnhex("" & DrsAgentTdms), vbTextCompare) <> 0 Then
      Call DrsAgentRefuse("not-review-layout", "DIAdem shows the review of another run.")
    End If
  End If
  result = ""
  Select Case op
    Case "readout"
    Case "set"
      Call DrsSetCursor(DrsAgentX)
    Case "step-frame"
      result = DrsStepFrame("" & DrsAgentDirection)
    Case "step-marker"
      result = DrsStepMarker("" & DrsAgentDirection)
    Case "step-gap"
      result = DrsStepGap("" & DrsAgentDirection)
    Case "step-dett"
      a = Empty
      b = Empty
      If DrsAgentHasNumber = "1" Then a = DrsAgentNumber
      If DrsAgentHasText = "1" Then b = DrsAgentUnhex("" & DrsAgentText)
      result = DrsStepDett("" & DrsAgentDirection, a, b)
    Case "step-visa"
      result = DrsStepVisa("" & DrsAgentDirection, DrsAgentNumber)
    Case "marker-add"
      result = DrsAddStationMarker(DrsAgentUnhex("" & DrsAgentText))
    Case "marker-remove"
      result = DrsRemoveStationMarker(DrsAgentUnhex("" & DrsAgentText))
    Case "report-cursor"
      result = DrsAgentReport(DrsReportCursor())
    Case "report-clip"
      ' Rows of the Markers group, as the driver resolved the selectors; B1 refuses a row that is not one.
      result = DrsAgentReport(DrsReportClip(DrsAgentX, DrsAgentNumber))
    Case Else
      Call DrsAgentRefuse("diadem-failed", "Unknown agent operation.")
  End Select
  ' VIEW draws what the command changed before the readout (DIAdem help, "Command: ProcessMessages").
  If op <> "readout" Then Call ProcessMessages()
  ' A station marker edit opens the review again; the readout is of the review DIAdem shows now.
  Set sheet = View.ActiveSheet
  If Not DrsIsReviewSheet(sheet) Then Call DrsAgentRefuse("not-review-layout", "DIAdem no longer shows the DRS Review.")
  DrsAgentOutX = sheet.Cursor.X1
  DrsAgentDo = "ok" & vbTab & DrsAgentReadout(sheet) & vbTab & DrsAgentHex("" & result)
End Function

' What VIEW shows at the cursor, for the driver to check against run.tdms: the review's run.tdms, the caption's row,
' whether the caption finished at this cursor, the picture's file name, each group's rows, and at the shown frame the
' FC-INDEX counts and first rows of DETT events, VISA calls and markers.
Function DrsAgentReadout(sheet)
  Dim cols, shown, tag, done, picture, fields, name, i
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  shown = DrsShownRow
  If Not DrsIsValue(shown) Then shown = -1
  tag = sheet.Areas("Frame details").TagTemporary
  done = "0"
  If IsNumeric(tag) And Not IsEmpty(tag) Then
    If CDbl(tag) = sheet.Cursor.X1 Then done = "1"
  End If
  picture = "" & sheet.Areas("Frame").DisplayObj.FileName
  fields = Array(DrsAgentHex("" & DrsReviewTdms), CStr(shown), done, DrsAgentHex(CreateObject("Scripting.FileSystemObject").GetFileName(picture)))
  For Each name In Array("Frames", "Markers", "DettEvents", "VisaCalls")
    If Data.Root.ChannelGroups.Exists(name) Then
      ReDim Preserve fields(UBound(fields) + 1)
      fields(UBound(fields)) = CStr(Data.Root.ChannelGroups(name).Channels("Time_s").Size)
    Else
      ReDim Preserve fields(UBound(fields) + 1)
      fields(UBound(fields)) = "-1"
    End If
  Next
  For Each name In Array("DettCount", "VisaCount", "MarkerCount", "FirstDettRow", "FirstVisaRow", "FirstMarkerRow")
    ReDim Preserve fields(UBound(fields) + 1)
    If shown > 0 Then fields(UBound(fields)) = CStr(cols(name).Values(shown)) Else fields(UBound(fields)) = "0"
  Next
  DrsAgentReadout = Join(fields, vbTab)
End Function

Function DrsAgentReport(written)
  DrsAgentReport = written(0) & vbTab & written(1) & vbTab & written(2)
End Function

Function DrsAgentHex(text)
  Dim i
  DrsAgentHex = ""
  For i = 1 To Len(text)
    DrsAgentHex = DrsAgentHex & Right("000" & Hex(AscW(Mid(text, i, 1)) And &HFFFF&), 4)
  Next
End Function

Function DrsAgentUnhex(text)
  Dim i
  DrsAgentUnhex = ""
  For i = 1 To Len(text) - 3 Step 4
    DrsAgentUnhex = DrsAgentUnhex & ChrW(CLng("&H" & Mid(text, i, 4)))
  Next
End Function
