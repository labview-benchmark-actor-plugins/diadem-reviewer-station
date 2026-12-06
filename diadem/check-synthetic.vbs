Option Explicit

Call CheckSyntheticReview()

Sub CheckSyntheticReview()
  Const fixtureStartMs = 1931246813000.5
  Dim props, sheet, positions, expectations, images, captions, i, x, picture, caption
  Dim response, previousX, fso
  Set props = Data.Root.Properties
  If Not props.Exists("t0_unix_ms") Then Err.Raise 1515, "T-015", "Open the synthetic DRS review first."
  If props("t0_unix_ms").Value <> fixtureStartMs Then Err.Raise 1515, "T-015", "Not the standard synthetic run. No cursor was moved."
  If Not View.Sheets.Exists("DRS Review") Then Err.Raise 1515, "T-015", "The DRS Review sheet is not open."
  Set sheet = View.Sheets("DRS Review")
  If VarType(sheet.TagTemporary) <> vbString Then Err.Raise 1515, "T-015", "Not a live DRS Review sheet."
  If sheet.TagTemporary <> "drs-review/run@1" Then Err.Raise 1515, "T-015", "Not a live DRS Review sheet."
  Set fso = CreateObject("Scripting.FileSystemObject")
  positions = Array(-0.1, 0, 0.08, 0.5, 2)
  images = Array("", "frame-00001.png", "frame-00001.png", "frame-00006.png", "frame-00024.png")
  captions = Array("No written frame", "Frame 1 at ", "Nearest packet: 2,", "Nearest packet: 7, 0 ms from cursor (unwritten)", "(past end)")
  expectations = Array("No picture; frame 1 is still ahead.", _
                       "Frame 1 at zero distance; not arrival-timed.", _
                       "Frame 1 remains; frame 2 is nearer but in the future.", _
                       "Frame 6 remains; the nearest packet is 7 and is unwritten.", _
                       "Frame 24 remains; the caption shows the distance past it.")

  Call WndShow("VIEW", "SHOW")
  Call sheet.Activate()
  previousX = sheet.Cursor.X1
  For i = 0 To UBound(positions)
    x = positions(i)
    sheet.Cursor.X1 = x
    Call View.Refresh()
    picture = fso.GetFileName(sheet.Areas("Frame").DisplayObj.FileName)
    caption = sheet.Areas("Frame details").DisplayObj.Text
    If Abs(sheet.Cursor.X1 - x) > 0.0000001 Or StrComp(picture, images(i), vbTextCompare) <> 0 Or _
       InStr(1, caption, captions(i), vbTextCompare) = 0 Then
      Call LogFileWrite("T-015 synthetic: FAIL at position " & (i + 1) & " of 5; timing not started.")
      Err.Raise 1515, "T-015", "Cursor, picture or caption mismatch. Left the failing position on screen."
    End If
    response = MsgBoxDisp("T-015 (" & (i + 1) & "/5), X = " & x & " s." & vbCrLf & expectations(i) & vbCrLf & _
      "Inspect the picture, caption and aligned crosshairs. Yes = match; No = mismatch; Cancel = stop.", _
      "MB_YESNOCANCEL", "MsgTypeNote", 3)
    If response = "IDNo" Then
      Call LogFileWrite("T-015 synthetic: FAIL at visual check " & (i + 1) & " of 5; timing not started.")
      Exit Sub
    ElseIf response <> "IDYes" Then
      sheet.Cursor.X1 = previousX
      Call View.Refresh()
      Call LogFileWrite("T-015 synthetic: INCOMPLETE; timing not started.")
      Exit Sub
    End If
  Next
  sheet.Cursor.X1 = previousX
  Call View.Refresh()
  Call LogFileWrite("T-015 synthetic: 5/5 visual checks confirmed; starting timing.")
  Call DrsTimeCursorSteps()
End Sub
