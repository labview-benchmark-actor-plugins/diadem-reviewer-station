Option Explicit
' The A5 and A6 received files (DRS-REQ-025, ADR-0022 decision 6, #49): the VIEW and REPORT state of the open DRS
' Review and two REPORT images, taken at two fixed cursor positions. tools/native-evidence-produce.ps1 opens the run
' through tools/open-review.ps1 (DRS-REQ-018) and starts DrsEvidenceInit and DrsEvidenceRun with ScriptStart over
' DIAdem.ToCommand, as tools/diadem-agent.ps1 starts diadem/agent-bridge.vbs. Every cursor move is the review's own
' DrsSetCursor, and the E5 page is diadem/report.vbs's own DrsReportPage, so the evidence shows what the operator sees.
'
' Positions:
'   open   the first timed sample of the run (Frames, Resources, Gpu, DettEvents, VisaCalls, Markers), where the
'          open leaves the cursor
'   mid    Frames/Time_s of the ceil(W/2)-th written frame (Written = 1), of W written frames
'
' For each position it writes state-<position>.txt, one value per line: <path> TAB <kind> TAB <value>, where kind is
' s (text as UTF-16 hex), n (a number as VBScript writes it, with "." as the decimal sign), b (True or False) or
' z (no value). tools/native-evidence-produce.mjs turns each into canonical JSON. No line holds an absolute path, a
' wall-clock time, a duration or a process or session id: a picture is named by its file name only.
' At mid it also exports two PNG files with REPORT's documented Sheet.ExportToImage, at a fixed size:
'   report-e5.png   the E5 page DrsReportPage builds at the cursor
'   view.png        the DRS Review sheet drawn on a REPORT sheet: DIAdem documents no image export of a VIEW sheet,
'                   so each area's display is drawn at the area's place with the same curves, X range and cursor
' It writes only into the given staging folder, which must be empty; the REPORT image export settings and REPORT's
' active sheet are restored, and the REPORT sheets it adds are removed, also after a failure. CmdExecuteSync can
' return 1 after DIAdem shows an error, so DrsEvidenceRun traps every error and the caller trusts only
' DrsEvidenceOut: "ok", or "error" TAB code TAB message as UTF-16 hex.

Const DrsEvidenceReportSheet = "DRS Report"
Const DrsEvidenceViewSheet = "DRS Evidence view"
' The PNG size in pixels, A4 landscape at 144 dpi; UseRatio FALSE makes REPORT use both.
Const DrsEvidenceWidth = 1684
Const DrsEvidenceHeight = 1191
Const DrsEvidenceTextSize = 1.2

Class DrsEvidenceLines
  Public Text
  Private Sub Class_Initialize()
    Text = ""
  End Sub
  Public Sub Add(path, kind, value)
    Text = Text & path & vbTab & kind & vbTab & value & vbLf
  End Sub
  Public Sub Txt(path, value)
    If IsNull(value) Or IsEmpty(value) Then
      Call Add(path, "z", "")
    Else
      Call Add(path, "s", DrsEvidenceHex("" & value))
    End If
  End Sub
  Public Sub Num(path, value)
    If DrsEvidenceIsNumber(value) Then Call Add(path, "n", DrsEvidenceNumber(value)) Else Call Add(path, "z", "")
  End Sub
  Public Sub Bool(path, value)
    If value Then Call Add(path, "b", "True") Else Call Add(path, "b", "False")
  End Sub
End Class

Sub DrsEvidenceInit()
  Dim name
  For Each name In Array("DrsEvidenceFolder", "DrsEvidenceOut")
    If Not ItemInfoGet(name) Then Call GlobalDim(name)
  Next
End Sub

Sub DrsEvidenceRun()
  Dim number, description
  DrsEvidenceOut = "error" & vbTab & "diadem-failed" & vbTab
  ' As diadem/agent-bridge.vbs: review.vbs's variables are DIAdem global variables only while launch.vbs registered it.
  If Not ItemInfoGet("DrsReviewTdms") Then
    DrsEvidenceOut = "error" & vbTab & "no-review" & vbTab & DrsEvidenceHex("No DRS Review is open in this DIAdem.")
    Exit Sub
  End If
  On Error Resume Next
  Call DrsEvidenceProduce(DrsEvidenceUnhex("" & DrsEvidenceFolder))
  number = Err.Number
  description = Err.Description
  On Error GoTo 0
  If number = 0 Then
    DrsEvidenceOut = "ok"
  Else
    DrsEvidenceOut = "error" & vbTab & DrsEvidenceCode(description) & vbTab & DrsEvidenceHex(DrsEvidenceMessage(description))
  End If
End Sub

' The code of a "[DRS-EVIDENCE:<code>]" or a report's "[DRS-REPORT:<code>]" refusal anywhere in the text: DIAdem puts its
' own words before an error raised across a registered user command.
Function DrsEvidenceCode(description)
  Dim marker, start, finish
  DrsEvidenceCode = "diadem-failed"
  For Each marker In Array("[DRS-EVIDENCE:", "[DRS-REPORT:")
    start = InStr(1, description, marker, vbBinaryCompare)
    If start > 0 Then
      finish = InStr(start, description, "]", vbBinaryCompare)
      If finish > start + Len(marker) Then
        DrsEvidenceCode = Mid(description, start + Len(marker), finish - start - Len(marker))
        Exit Function
      End If
    End If
  Next
End Function

Function DrsEvidenceMessage(description)
  Dim marker, start, finish
  DrsEvidenceMessage = description
  For Each marker In Array("[DRS-EVIDENCE:", "[DRS-REPORT:")
    start = InStr(1, description, marker, vbBinaryCompare)
    If start > 0 Then
      finish = InStr(start, description, "]", vbBinaryCompare)
      If finish > 0 Then
        DrsEvidenceMessage = LTrim(Mid(description, finish + 1))
        Exit Function
      End If
    End If
  Next
End Function

Sub DrsEvidenceRequire(condition, code, message)
  If Not condition Then Err.Raise vbObjectError + 1517, "DRS Evidence", "[DRS-EVIDENCE:" & code & "] " & message
End Sub

Sub DrsEvidenceProduce(folder)
  Dim fso, review, positions, i, saved, activeReport, number, source, description
  Set fso = CreateObject("Scripting.FileSystemObject")
  Call DrsEvidenceRequire(Not IsEmpty(DrsReviewTdms), "no-review", "No DRS Review is open in this DIAdem.")
  Set review = View.ActiveSheet
  Call DrsEvidenceRequire(DrsIsReviewSheet(review), "not-review-layout", "Activate the DRS Review sheet.")
  Call DrsEvidenceRequire(fso.FolderExists(folder), "staging", "The staging folder does not exist.")
  Call DrsEvidenceRequire(fso.GetFolder(folder).Files.Count = 0 And fso.GetFolder(folder).SubFolders.Count = 0, _
    "staging", "The staging folder is not empty.")
  ' DIAdem 2026's ExportToImage silently writes nothing below a folder whose name starts with a dot.
  Call DrsEvidenceRequire(InStr(1, fso.GetAbsolutePathName(folder) & "\", "\.", vbBinaryCompare) = 0, _
    "staging", "The staging folder path has a folder name that starts with a dot.")
  Call DrsEvidenceRequire(Not Report.Sheets.Exists(DrsEvidenceReportSheet) And Not Report.Sheets.Exists(DrsEvidenceViewSheet), _
    "report-busy", "A REPORT sheet named " & DrsEvidenceReportSheet & " or " & DrsEvidenceViewSheet & " exists; remove it and try again.")
  positions = DrsEvidencePositions()
  activeReport = Report.ActiveSheet.Name
  saved = DrsEvidenceSaveExport()
  On Error Resume Next
  Call DrsEvidenceSetExport(Array(ePNGBitsPerPixelRGB24, False, DrsEvidenceWidth, DrsEvidenceHeight))
  If Err.Number = 0 Then
    For i = 0 To UBound(positions)
      Call DrsEvidenceAt(fso, folder, review, positions(i)(0), positions(i)(1), positions(i)(2))
      If Err.Number <> 0 Then Exit For
    Next
  End If
  number = Err.Number
  source = Err.Source
  description = Err.Description
  Err.Clear
  Call DrsEvidenceSetExport(saved)
  Err.Clear
  If Report.Sheets.Exists(DrsEvidenceReportSheet) Then Call Report.Sheets.Remove(DrsEvidenceReportSheet)
  Err.Clear
  If Report.Sheets.Exists(DrsEvidenceViewSheet) Then Call Report.Sheets.Remove(DrsEvidenceViewSheet)
  Err.Clear
  If Report.Sheets.Exists(activeReport) Then Call Report.Sheets(activeReport).Activate()
  Err.Clear
  On Error GoTo 0
  If number <> 0 Then Err.Raise number, source, description
End Sub

Function DrsEvidenceSaveExport()
  With Report.Settings.ImageExport.PNG
    DrsEvidenceSaveExport = Array(.BitsPerPixel, .UseRatio, .Width, .Height)
  End With
End Function

Sub DrsEvidenceSetExport(settings)
  With Report.Settings.ImageExport.PNG
    .BitsPerPixel = settings(0)
    .UseRatio = settings(1)
    .Width = settings(2)
    .Height = settings(3)
  End With
End Sub

' Array(Array(name, x, images), ...): the fixed positions, in the order they are visited.
Function DrsEvidencePositions()
  Dim groups, key, times, xMin, written, count, target, row
  Set groups = Data.Root.ChannelGroups
  For Each key In Array("Frames", "Resources", "Gpu", "DettEvents", "VisaCalls", "Markers")
    Set times = groups(key).Channels("Time_s")
    If times.Size > 0 Then
      If IsEmpty(xMin) Then
        xMin = times.Values(1)
      ElseIf times.Values(1) < xMin Then
        xMin = times.Values(1)
      End If
    End If
  Next
  Call DrsEvidenceRequire(Not IsEmpty(xMin), "no-samples", "The run has no timed samples.")
  Set written = groups("Frames").Channels("Written")
  count = 0
  For row = 1 To written.Size
    If written.Values(row) = 1 Then count = count + 1
  Next
  Call DrsEvidenceRequire(count > 0, "no-written-frame", "The run has no written frame, so there is no mid position.")
  target = (count + 1) \ 2
  count = 0
  For row = 1 To written.Size
    If written.Values(row) = 1 Then
      count = count + 1
      If count = target Then Exit For
    End If
  Next
  DrsEvidencePositions = Array(Array("open", xMin, False), Array("mid", groups("Frames").Channels("Time_s").Values(row), True))
End Function

Sub DrsEvidenceAt(fso, folder, review, name, x, images)
  Dim out, page, stream
  Call DrsSetCursor(x)
  Call View.Refresh()
  Call ProcessMessages()
  Set out = New DrsEvidenceLines
  Call out.Txt("schema", "diadem-reviewer-station/a5-state@1")
  Call out.Txt("position", name)
  Call DrsEvidenceView(fso, out, review)
  Call DrsEvidencePortal(out)
  Call DrsEvidenceFrame(fso, out)
  Call DrsReportPage(fso, "Report at the cursor", 1, 1, Empty, review.Cursor.X1)
  Set page = Report.Sheets(DrsEvidenceReportSheet)
  Call DrsEvidenceReport(fso, out, page)
  If images Then Call DrsEvidenceExport(fso, page, fso.BuildPath(folder, "report-e5.png"))
  Call Report.Sheets.Remove(DrsEvidenceReportSheet)
  If images Then Call DrsEvidenceDrawView(fso, folder, review)
  Set stream = fso.CreateTextFile(fso.BuildPath(folder, "state-" & name & ".txt"), False, True)
  stream.Write out.Text
  stream.Close
End Sub

' DIAdem 2026 writes the extension in capitals (report-e5.PNG), so the file is renamed to its exact name in two steps:
' a rename that changes only the case fails with "File already exists".
Sub DrsEvidenceExport(fso, page, file)
  Dim name, written
  name = fso.GetFileName(file)
  Call page.ExportToImage(file, eImageExportTypePNG)
  Call DrsEvidenceRequire(fso.FileExists(file), "export-failed", "DIAdem REPORT wrote no " & name & ".")
  Set written = fso.GetFile(file)
  If written.Name <> name Then
    written.Name = name & ".part"
    written.Name = name
  End If
End Sub

' Every VIEW sheet and area, and the review's own cursor, frame row and X range.
Sub DrsEvidenceView(fso, out, review)
  Dim i, j, k, sheet, area, p, q, obj, kind
  Call out.Txt("view.activeSheet", View.ActiveSheet.Name)
  For i = 1 To View.Sheets.Count
    Set sheet = View.Sheets(i)
    p = "view.sheets[" & (i - 1) & "]"
    Call out.Txt(p & ".name", sheet.Name)
    For j = 1 To sheet.Areas.Count
      Set area = sheet.Areas(j)
      q = p & ".areas[" & (j - 1) & "]"
      kind = "" & area.DisplayObjType
      Call out.Txt(q & ".name", area.Name)
      Call out.Txt(q & ".type", kind)
      Call out.Num(q & ".margins.top", Round(area.TopMargin, 6))
      Call out.Num(q & ".margins.left", Round(area.LeftMargin, 6))
      Call out.Num(q & ".margins.right", Round(area.RightMargin, 6))
      Call out.Num(q & ".margins.bottom", Round(area.BottomMargin, 6))
      Set obj = area.DisplayObj
      Select Case kind
        Case "CurveChart2D"
          For k = 1 To obj.Curves2D.Count
            Call out.Txt(q & ".curves[" & (k - 1) & "].x", obj.Curves2D(k).XChannelName)
            Call out.Txt(q & ".curves[" & (k - 1) & "].y", obj.Curves2D(k).YChannelName)
            Call out.Txt(q & ".curves[" & (k - 1) & "].type", obj.Curves2D(k).Type)
          Next
          If sheet.Name = review.Name Then
            Call out.Num(q & ".xBegin", obj.XBegin)
            Call out.Num(q & ".xEnd", obj.XEnd)
          End If
        Case "Picture"
          Call out.Txt(q & ".picture", fso.GetFileName("" & obj.FileName))
        Case "TextBox"
          Call out.Txt(q & ".text", obj.Text)
        Case "ChannelTable"
          For k = 1 To obj.Columns.Count
            Call out.Txt(q & ".columns[" & k - 1 & "]", obj.Columns(k).ChannelName)
          Next
      End Select
    Next
  Next
  Call out.Num("view.cursor.x1", review.Cursor.X1)
  Call out.Num("view.shownRow", DrsShownRow)
End Sub

' The Data Portal: each group's channels, their lengths and data types; no property, as several hold paths or times.
Sub DrsEvidencePortal(out)
  Dim groups, i, j, p, q, channel
  Set groups = Data.Root.ChannelGroups
  For i = 1 To groups.Count
    p = "portal.groups[" & (i - 1) & "]"
    Call out.Txt(p & ".name", groups(i).Name)
    For j = 1 To groups(i).Channels.Count
      Set channel = groups(i).Channels(j)
      q = p & ".channels[" & (j - 1) & "]"
      Call out.Txt(q & ".name", channel.Name)
      Call out.Num(q & ".size", channel.Size)
      Call out.Num(q & ".dataType", channel.DataType)
    Next
  Next
End Sub

' E1 at the frame the review shows: the frame's row and its trace window's counts and first rows.
Sub DrsEvidenceFrame(fso, out)
  Dim frames, row, key
  row = DrsShownRow
  Call out.Num("frame.row", row)
  If row = 0 Then Exit Sub
  Set frames = Data.Root.ChannelGroups("Frames").Channels
  Call out.Num("frame.time", frames("Time_s").Values(row))
  Call out.Txt("frame.image", fso.GetFileName(DrsText(frames("Image"), row, "")))
  For Each key In Array("FrameIndex", "Written", "ArrivalTimed", "Interval_s", "Gap", "DettCount", "FirstDettRow", _
                        "VisaCount", "FirstVisaRow", "MarkerCount", "FirstMarkerRow", "NextWrittenRow")
    Call out.Num("frame.e1." & key, frames(key).Values(row))
  Next
End Sub

' The E5 page's objects in the order DrsReportPage added them: texts as set, the picture by its file name.
Sub DrsEvidenceReport(fso, out, page)
  Dim i, item, p
  Call out.Txt("report.sheet", page.Name)
  Call out.Num("report.ratio", Round(page.Dimensions.Ratio, 6))
  For i = 1 To page.Objects.Count
    Set item = page.Objects(i)
    p = "report.objects[" & (i - 1) & "]"
    Call out.Txt(p & ".name", item.Name)
    Call out.Num(p & ".type", item.ObjectType)
    If item.ObjectType = eReportObjectText Then
      Call out.Txt(p & ".text", item.Text)
      Call out.Num(p & ".size", item.Font.Size)
      Call out.Txt(p & ".font", item.Font.Name)
      Call out.Num(p & ".x", item.PositionXY.X)
      Call out.Num(p & ".y", item.PositionXY.Y)
    ElseIf item.ObjectType = eReportObjectImage Then
      Call out.Txt(p & ".picture", fso.GetFileName("" & item.FileName))
      With item.Position.ByCoordinate
        Call out.Num(p & ".x1", .X1)
        Call out.Num(p & ".x2", .X2)
        Call out.Num(p & ".y1", .Y1)
        Call out.Num(p & ".y2", .Y2)
      End With
    End If
  Next
End Sub

' The review sheet on a REPORT sheet: each area at its own place, its name above it, and its display: a chart's curves
' with the chart's X range and the cursor as a constant line, the frame picture, the caption's lines, the table's
' columns. Y axes scale automatically. Every text stays inside its area (DrsEvidenceAreaLines).
Sub DrsEvidenceDrawView(fso, folder, review)
  Dim page, j, area, kind, x1, x2, y1, y2, obj, k, axis, curve, shape, lines, n, columns, ratio, width, nameY, top
  Set page = Report.Sheets.Add(DrsEvidenceViewSheet)
  page.Dimensions.UseLocalSettings = True
  page.Dimensions.Orientation = ePageOrientationLandscape
  ' As DrsReportPage: the sheet's ratio of height to width sets how wide a character is.
  ratio = page.Dimensions.Ratio
  If Not IsNumeric(ratio) Then ratio = 0
  Call DrsEvidenceRequire(ratio > 0, "diadem-failed", "DIAdem REPORT gave no page format for the evidence view.")
  For j = 1 To review.Areas.Count
    Set area = review.Areas(j)
    kind = "" & area.DisplayObjType
    x1 = area.LeftMargin
    x2 = 100 - area.RightMargin
    y1 = area.BottomMargin
    y2 = 100 - area.TopMargin
    Set obj = area.DisplayObj
    width = x2 - x1 - 1
    ' A text is drawn to the right of and above its position (eRelativePositionRightTop), so it covers [Y, Y + size]:
    ' the name's top is 0.5 below the area's top, and the first row of the area's text is one row below the name.
    nameY = y2 - 0.5 - DrsEvidenceTextSize
    top = nameY - DrsReportLineStep * DrsEvidenceTextSize
    If width > 0 And nameY >= y1 Then Call DrsReportText(page, "Area " & j, _
      DrsReportCut("" & area.Name, width / (DrsEvidenceTextSize * ratio)), x1 + 0.5, nameY, DrsEvidenceTextSize, DrsReportFont)
    Select Case kind
      Case "CurveChart2D"
        Set axis = page.Objects.Add(eReportObject2DAxisSystem, "Chart " & j)
        With axis.Position.ByCoordinate
          .X1 = x1
          .X2 = x2
          .Y1 = y1
          .Y2 = y2 - 2.5
        End With
        For k = 1 To obj.Curves2D.Count
          If obj.Curves2D(k).Type = "Spike" Then shape = e2DShapeSpikes Else shape = e2DShapeLine
          Set curve = axis.Curves2D.Add(shape, "Curve " & j & "_" & k)
          curve.Shape.XChannel.Reference = obj.Curves2D(k).XChannelName
          curve.Shape.YChannel.Reference = obj.Curves2D(k).YChannelName
        Next
        Set curve = axis.Curves2D.Add(e2DShapeConstant, "Cursor " & j)
        curve.Shape.XConstant.Reference = review.Cursor.X1
        axis.XAxis.Scaling.AutoScalingType = eAxisAutoScalingManual
        axis.XAxis.Scaling.Begin = obj.XBegin
        axis.XAxis.Scaling.End = obj.XEnd
      Case "Picture"
        If Len("" & obj.FileName) > 0 Then
          With page.Objects.Add(eReportObjectImage, "Picture " & j)
            .Position.ByCoordinate.X1 = x1
            .Position.ByCoordinate.X2 = x2
            .Position.ByCoordinate.Y1 = y1
            .Position.ByCoordinate.Y2 = y2 - 2.5
            .FileName = obj.FileName
          End With
        End If
      Case "TextBox"
        lines = DrsEvidenceAreaLines(Split(Replace("" & obj.Text, vbCr, ""), vbLf), width, top, y1, ratio)
        For n = 0 To UBound(lines)
          Call DrsReportText(page, "Text " & j & "_" & (n + 1), lines(n), x1 + 0.5, top - n * DrsReportLineStep * DrsEvidenceTextSize, _
            DrsEvidenceTextSize, DrsReportFont)
        Next
      Case "ChannelTable"
        columns = ""
        For k = 1 To obj.Columns.Count
          If k > 1 Then columns = columns & ", "
          columns = columns & obj.Columns(k).ChannelName
        Next
        lines = DrsEvidenceAreaLines(Array(columns), width, top, y1, ratio)
        For n = 0 To UBound(lines)
          Call DrsReportText(page, "Columns " & j & "_" & (n + 1), lines(n), x1 + 0.5, top - n * DrsReportLineStep * DrsEvidenceTextSize, _
            DrsEvidenceTextSize, DrsReportFont)
        Next
    End Select
  Next
  Call DrsEvidenceExport(fso, page, fso.BuildPath(folder, "view.png"))
  Call Report.Sheets.Remove(DrsEvidenceViewSheet)
End Sub

' The rows of text that fit an area width wide (percent of the page width), at DrsEvidenceTextSize, one row step apart
' from Y = top down, where a row at Y covers [Y, Y + size] (text drawn right of and above its position): a row is kept
' while its Y is at or above bottom, as diadem/report.vbs's DrsReportFit keeps a column's rows. Each line wraps as
' report.vbs wraps a page's lines (DrsReportWrap, width / (size * ratio) em), in the rows left; a line that still does
' not fit is cut to one row with "..." (DrsReportCut); when rows run out before the lines do, the last row ends with
' "...".
Function DrsEvidenceAreaLines(lines, width, top, bottom, ratio)
  Dim rows, ems, step, placed, i, parts, k, last
  placed = Array()
  DrsEvidenceAreaLines = placed
  If width <= 0 Then Exit Function
  step = DrsReportLineStep * DrsEvidenceTextSize
  rows = 0
  If top >= bottom Then rows = Int((top - bottom) / step + 0.0001) + 1
  ems = width / (DrsEvidenceTextSize * ratio)
  For i = 0 To UBound(lines)
    If UBound(placed) + 1 >= rows Then
      If UBound(placed) >= 0 Then
        last = placed(UBound(placed))
        placed(UBound(placed)) = RTrim(Left(last, DrsReportFitChars(last, ems - 3 * DrsReportNarrowEm))) & "..."
      End If
      Exit For
    End If
    parts = DrsReportWrap(lines(i), ems, rows - UBound(placed) - 1)
    If IsEmpty(parts) Then parts = Array(DrsReportCut(lines(i), ems))
    For k = 0 To UBound(parts)
      ReDim Preserve placed(UBound(placed) + 1)
      placed(UBound(placed)) = parts(k)
    Next
  Next
  DrsEvidenceAreaLines = placed
End Function

Function DrsEvidenceIsNumber(value)
  DrsEvidenceIsNumber = False
  Select Case VarType(value)
    Case vbInteger, vbLong, vbSingle, vbDouble, vbCurrency, vbByte, vbDecimal
      ' NaN never equals itself.
      DrsEvidenceIsNumber = (value = value)
  End Select
End Function

' A number as text with "." as the decimal sign, whatever the Windows locale.
Function DrsEvidenceNumber(value)
  Dim decimalSign
  decimalSign = Mid(CStr(0.5), 2, 1)
  DrsEvidenceNumber = Replace(CStr(value), decimalSign, ".")
End Function

Function DrsEvidenceHex(text)
  Dim i
  DrsEvidenceHex = ""
  For i = 1 To Len(text)
    DrsEvidenceHex = DrsEvidenceHex & Right("000" & Hex(AscW(Mid(text, i, 1)) And &HFFFF&), 4)
  Next
End Function

Function DrsEvidenceUnhex(text)
  Dim i
  DrsEvidenceUnhex = ""
  For i = 1 To Len(text) - 3 Step 4
    DrsEvidenceUnhex = DrsEvidenceUnhex & ChrW(CLng("&H" & Mid(text, i, 4)))
  Next
End Function
