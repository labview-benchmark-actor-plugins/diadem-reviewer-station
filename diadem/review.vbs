Option Explicit

Sub DrsRequire(condition, message)
  If Not condition Then Err.Raise vbObjectError + 1515, "DRS Review", message
End Sub

' Marks a refusal because the DIAdem session cannot take the review. tools/drs-entry.ps1 maps the marker to its
' session exit code and prints the refusal without it.
Function DrsSessionRefusal(message)
  DrsSessionRefusal = "[DRS-SESSION] " & message
End Function

Function DrsChart(area)
  area.DisplayObjType = "CurveChart2D"
  Set DrsChart = area.DisplayObj
End Function

Function DrsCurve(chart, group, yName)
  Set DrsCurve = chart.Curves2D.Add(group.Channels("Time_s").GetReference(eRefTypeNameName), _
                                    group.Channels(yName).GetReference(eRefTypeNameName))
End Function

Sub DrsEvents(chart, group, yName, labelName, isTrace)
  Dim curve
  If group.Channels("Time_s").Size = 0 Then Exit Sub
  Set curve = DrsCurve(chart, group, yName)
  curve.Type = "Spike"
  curve.LabelMode = eVIEWLabelModeChannel
  curve.LabelChannelName = group.Channels(labelName).GetReference(eRefTypeNameName)
  If isTrace And group.Channels("Time_s").Size > 1000 Then
    ' Keep every spike and table row; only limit the decoration on dense traces.
    curve.MarkerType = "none"
    curve.LabelRepetitionMode = eVIEWLabelRepetitionMaxNPoints
    curve.LabelIntervalPoints = 25
  Else
    curve.MarkerType = "square"
    curve.MarkerFrequencyMode = "CalcNPoint"
    curve.MarkerIntervalPoints = 1
    curve.LabelRepetitionMode = eVIEWLabelRepetitionEveryPoint
  End If
End Sub

' Read the run's root properties from its header so a refused run never reaches the Data Portal.
Sub DrsCheckRun(tdms)
  Dim access, store, props, schema, folder, fso
  Set access = CreateDataFileHeaderAccess
  Set store = access.Open(tdms, "TDMS", True)
  Set props = store.RootElements(1).Properties
  props.ListInstanceProperties = True
  Call DrsRequire(props.Exists("drs_schema"), "Not a DRS run. Use run.tdms produced by drs-convert.")
  schema = props("drs_schema").Value
  folder = ""
  If props.Exists("lba_run_dir") Then folder = props("lba_run_dir").Value
  Set props = Nothing
  Set store = Nothing
  Call DrsRequire(schema = "diadem-reviewer-station/run@1", "Unsupported DRS run schema.")
  Set fso = CreateObject("Scripting.FileSystemObject")
  Call DrsRequire(Mid(folder, 2, 2) = ":\" And Len(folder) > 3, "Frames must be in a trusted local capture folder.")
  Call DrsRequire(fso.FolderExists(folder), "Original capture folder is missing. Convert the run on this laptop.")
End Sub

' Opens the run, or leaves the Data Portal and VIEW as they were and raises the reason.
Sub DrsOpenReview(tdms)
  Dim groups, group, props, rootValues, groupCount, cursorCallbacks, i, key, number, source, description, rollback
  Set groups = Data.Root.ChannelGroups
  Call DrsRequire(Not View.Sheets.Exists("DRS Review"), DrsSessionRefusal("DRS Review already exists. Use its sheet or start a separate review session."))
  ' A fresh Data Portal may contain its default group without any channels.
  For i = 1 To groups.Count
    Set group = groups(i)
    Call DrsRequire(group.Channels.Count = 0, DrsSessionRefusal("Data Portal is not empty. Use an empty review session; DRS will not clear your data."))
    For Each key In Array("Frames", "Resources", "Gpu", "DettEvents", "VisaCalls", "Markers", "Uniform")
      Call DrsRequire(StrComp(group.Name, key, vbTextCompare) <> 0, DrsSessionRefusal("Data Portal already contains a station group. Use an empty review session."))
    Next
  Next
  Call DrsCheckRun(tdms)
  groupCount = groups.Count
  Set props = Data.Root.Properties
  Set rootValues = CreateObject("Scripting.Dictionary")
  rootValues.CompareMode = vbTextCompare
  For i = 1 To props.Count
    rootValues(props(i).Name) = props(i).Value
  Next
  cursorCallbacks = View.Events.OnCursorChanged
  On Error Resume Next
  Call DrsBuildReview(tdms)
  If Err.Number = 0 Then Exit Sub
  number = Err.Number
  source = Err.Source
  description = Err.Description
  On Error GoTo 0
  rollback = DrsUndoOpen(groupCount, rootValues, cursorCallbacks)
  If Len(rollback) > 0 Then description = description & " Rollback incomplete: " & rollback
  Err.Raise number, source, description
End Sub

Sub DrsRecordRollbackError(ByRef failures, number, description)
  If number <> 0 Then failures = failures & " [" & number & "] " & description
  Err.Clear
End Sub

' Restore callbacks before removing this run's additions and restoring overwritten root values.
Function DrsUndoOpen(groupCount, rootValues, cursorCallbacks)
  Dim groups, props, i, key, value, original, failures
  failures = ""
  On Error Resume Next
  If View.Events.OnCursorChanged <> cursorCallbacks Then View.Events.OnCursorChanged = cursorCallbacks
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  If View.Sheets.Exists("DRS Review") Then Call View.Sheets.Remove("DRS Review")
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Set groups = Data.Root.ChannelGroups
  For i = groups.Count To groupCount + 1 Step -1
    Call groups.Remove(i)
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  Set props = Data.Root.Properties
  For i = props.Count To 1 Step -1
    If Not rootValues.Exists(props(i).Name) Then Call props.Remove(i)
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  For Each key In rootValues.Keys
    value = props(key).Value
    original = rootValues(key)
    If IsNull(value) Or IsNull(original) Then
      If IsNull(value) <> IsNull(original) Then props(key).Value = original
    ElseIf VarType(value) <> VarType(original) Then
      props(key).Value = original
    ElseIf value <> original Then
      props(key).Value = original
    End If
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  DrsUndoOpen = Trim(failures)
End Function

Sub DrsBuildReview(tdms)
  Dim groups, sheet, resources, disk, gpu, dett, visa, markers, picture, caption, table
  Dim hostChart, diskChart, gpuChart, channel, curve, level, i, group, times, xMin, xMax, key
  Call DataFileLoad(tdms, "TDMS", "Load")
  Set groups = Data.Root.ChannelGroups
  Set group = groups("Frames")
  Set channel = Nothing
  For i = 1 To group.Channels.Count
    If StrComp(group.Channels(i).Name, "ShownRow", vbTextCompare) = 0 Then
      Set channel = group.Channels(i)
      Exit For
    End If
  Next
  Call DrsRequire(Not (channel Is Nothing), "Frames/ShownRow is missing. Reconvert the original capture with the current drs-convert to a new station output.")
  Call DrsRequire(channel.Size = group.Channels("Time_s").Size, "Frames/ShownRow is incomplete. Reconvert the original capture with the current drs-convert to a new station output.")
  Set sheet = View.Sheets.Add("DRS Review")
  Set resources = sheet.ActiveArea
  Set picture = resources.SplitRight("Frame", 0.34)
  Set table = picture.SplitBottom("Event table", 0.42)
  Set caption = picture.SplitBottom("Frame details", 0.25)
  Set markers = resources.SplitBottom("Markers", 1/6)
  Set visa = resources.SplitBottom("VISA", 1/5)
  Set dett = resources.SplitBottom("DETT", 1/4)
  Set gpu = resources.SplitBottom("GPU", 1/3)
  Set disk = resources.SplitBottom("Disk rates", 1/2)
  picture.DisplayObjType = "Picture"
  caption.DisplayObjType = "TextBox"
  table.DisplayObjType = "ChannelTable"
  table.DisplayObj.CursorMode = eVIEWChannelTableHighlightRows

  Set hostChart = DrsChart(resources)
  Set diskChart = DrsChart(disk)
  Set gpuChart = DrsChart(gpu)
  Set group = groups("Resources")
  hostChart.YScaling = "n axes [phys.]"
  hostChart.UseCurveRelatedYScaling = True
  Call hostChart.YScalingList.Add("Percent", "%")
  Call hostChart.YScalingList.Add("Memory", "MB")
  For Each key In Array("CpuPct", "DiskPct", "RamMb")
    Set curve = DrsCurve(hostChart, group, key)
    If key = "RamMb" Then
      curve.CurveRelatedYScalingName = "Memory"
    Else
      curve.CurveRelatedYScalingName = "Percent"
    End If
  Next
  For Each channel In group.Channels
    If Left(channel.Name, 4) = "Disk" And Right(channel.Name, 3) = "MBs" Then Call DrsCurve(diskChart, group, channel.Name)
  Next
  gpuChart.YScaling = "n axes [phys.]"
  Set group = groups("Gpu")
  For Each channel In group.Channels
    If Left(channel.Name, 3) = "Gpu" Then Call DrsCurve(gpuChart, group, channel.Name)
  Next
  Call DrsEvents(DrsChart(dett), groups("DettEvents"), "EventType", "VI", True)
  Call DrsEvents(DrsChart(visa), groups("VisaCalls"), "Duration_s", "Call", True)
  Set group = groups("Markers")
  ' This display-only ordinate stays in the Data Portal; never write it back to the TDMS.
  Set level = group.Channels.Add("DRSMarkerLevel", DataTypeChnFloat64)
  For i = 1 To group.Channels("Time_s").Size
    level.Values(i) = 1
  Next
  Call DrsEvents(DrsChart(markers), group, level.Name, "Label", False)
  For Each key In Array("DettEvents/Time_s", "DettEvents/VI", "DettEvents/Event", _
                        "VisaCalls/Time_s", "VisaCalls/Call", "Markers/Time_s", "Markers/Label")
    Call table.DisplayObj.Columns.Add(key)
  Next

  For Each key In Array("Frames", "Resources", "Gpu", "DettEvents", "VisaCalls", "Markers")
    Set times = groups(key).Channels("Time_s")
    If times.Size > 0 Then
      If IsEmpty(xMin) Or times.Values(1) < xMin Then xMin = times.Values(1)
      If IsEmpty(xMax) Or times.Values(times.Size) > xMax Then xMax = times.Values(times.Size)
    End If
  Next
  Call DrsRequire(Not IsEmpty(xMin), "Run contains no timed samples to display.")
  If xMax = xMin Then xMax = xMin + 0.1
  Call WndShow("VIEW", "SHOW")
  Call sheet.Activate()
  resources.Active = True
  sheet.Cursor.Type = "Crosshair"
  sheet.Cursor.Mode = "arbitrary"
  sheet.TagTemporary = "drs-review/run@1"
  Call DrsZoomAll(xMin, xMax)
  If Not DrsHasUserCommand(View.Events.OnCursorChanged, "DrsCursorChanged") Then
    Call AddUserCommandToEvent("View.Events.OnCursorChanged", "DrsCursorChanged")
  End If
  sheet.Cursor.X1 = xMin
  Call DrsCursorChanged(sheet.Cursor)
  Call View.Refresh()
End Sub

' NI does not document the list separator, so match the whole command name between non-identifier characters.
Function DrsHasUserCommand(callbacks, command)
  Dim pattern
  Set pattern = New RegExp
  pattern.Pattern = "(^|[^A-Za-z0-9_])" & command & "($|[^A-Za-z0-9_])"
  pattern.IgnoreCase = True
  DrsHasUserCommand = pattern.Test("" & callbacks)
End Function

Sub DrsZoomAll(leftX, rightX)
  Dim area
  Call DrsRequire(View.ActiveSheet.Name = "DRS Review", "Activate the DRS Review sheet first.")
  Call DrsRequire(rightX > leftX, "Zoom end must be after start, in seconds.")
  For Each area In View.ActiveSheet.Areas
    If area.DisplayObjType = "CurveChart2D" Then Call area.DisplayObj.SetZoom(leftX, 0, rightX, 0, True)
  Next
End Sub

' Upper bound keeps the last packet on a tie; its index gives the causal written row without scanning gaps.
Sub DrsFrameRows(times, shownRows, x, ByRef shown, ByRef nearest)
  Dim lo, hi, mid
  lo = 1 : hi = times.Size + 1
  Do While lo < hi
    mid = lo + (hi - lo) \ 2
    If times.Values(mid) <= x Then lo = mid + 1 Else hi = mid
  Loop
  shown = lo - 1
  nearest = shown
  If lo <= times.Size Then
    If shown = 0 Then
      nearest = lo
    ElseIf times.Values(lo) - x < x - times.Values(shown) Then
      nearest = lo
    End If
  End If
  If shown > 0 Then shown = shownRows.Values(shown)
End Sub

Sub DrsCursorChanged(cursor)
  Dim sheet, cols, times, x, row, nearest, info, image, name, fso, picture, caption, arrival
  Set sheet = cursor.Sheet
  If sheet.Name <> "DRS Review" Then Exit Sub
  If VarType(sheet.TagTemporary) <> vbString Then Exit Sub
  If sheet.TagTemporary <> "drs-review/run@1" Then Exit Sub
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  Set times = cols("Time_s")
  Set picture = sheet.Areas("Frame").DisplayObj
  Set caption = sheet.Areas("Frame details").DisplayObj
  x = cursor.X1
  Call DrsFrameRows(times, cols("ShownRow"), x, row, nearest)
  image = ""
  If row = 0 Then
    info = "No written frame at or before this cursor."
  Else
    Set fso = CreateObject("Scripting.FileSystemObject")
    name = cols("Image").Values(row)
    Call DrsRequire(fso.GetFileName(name) = name And InStr(name, ":") = 0 And LCase(Right(name, 4)) = ".png", "Invalid frame filename; expected a PNG basename.")
    image = fso.BuildPath(Data.Root.Properties("lba_run_dir").Value, name)
    If Not fso.FileExists(image) Then
      picture.FileName = ""
      caption.Text = "Written frame PNG is missing. Restore the original capture folder."
      Err.Raise vbObjectError + 1515, "DRS Review", caption.Text
    End If
    arrival = cols("ArrivalTimed").Values(row)
    If arrival = 1 Then
      arrival = "yes"
    ElseIf arrival = 0 Then
      arrival = "no"
    Else
      arrival = "unknown"
    End If
    info = "Frame " & cols("FrameIndex").Values(row) & " at " & times.Values(row) & " s; " & _
           Round((x - times.Values(row)) * 1000, 3) & " ms behind cursor; arrival-timed: " & arrival
    If x > times.Values(times.Size) Then info = info & " (past end)"
  End If
  If nearest <> row Then
    info = info & vbCrLf & "Nearest packet: " & cols("FrameIndex").Values(nearest) & _
           ", " & Round((times.Values(nearest) - x) * 1000, 3) & " ms from cursor"
    If cols("Written").Values(nearest) = 0 Then info = info & " (unwritten)"
  End If
  If picture.FileName <> image Then picture.FileName = image
  caption.Text = info
  sheet.Areas("Frame details").TagTemporary = x
End Sub

Sub DrsTimeCursorSteps()
  Dim sheet, cols, times, i, first, last, target, elapsed(99), j, sample, marker, previousX, previousImage
  Set sheet = View.ActiveSheet
  Call DrsRequire(sheet.Name = "DRS Review", "Activate the DRS Review sheet first.")
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  Set times = cols("Time_s")
  For i = 1 To times.Size
    If cols("Written").Values(i) = 1 Then
      If IsEmpty(first) Then first = i
      last = i
    End If
  Next
  Call DrsRequire(Not IsEmpty(first), "Timing needs two distinct written frames.")
  Call DrsRequire(times.Values(first) < times.Values(last), "Timing needs two distinct written frame times.")
  Call WndShow("VIEW", "SHOW")
  previousX = sheet.Cursor.X1
  sheet.Cursor.X1 = times.Values(last)
  Call View.Refresh()
  previousImage = sheet.Areas("Frame").DisplayObj.FileName
  For i = 0 To 99
    If (i Mod 2) = 0 Then target = first Else target = last
    sheet.Areas("Frame details").TagTemporary = "waiting"
    Call StopWatchReset(49)
    sheet.Cursor.X1 = times.Values(target)
    Call View.Refresh()
    sample = StopWatch(49) * 1000
    marker = sheet.Areas("Frame details").TagTemporary
    Call DrsRequire(IsNumeric(marker), "Cursor callback did not finish; no timing verdict.")
    Call DrsRequire(CDbl(marker) = times.Values(target), "Cursor did not reach the requested time; no timing verdict.")
    Call DrsRequire(sheet.Areas("Frame").DisplayObj.FileName <> previousImage, "Picture did not change; no timing verdict.")
    previousImage = sheet.Areas("Frame").DisplayObj.FileName
    j = i
    Do While j > 0
      If elapsed(j - 1) <= sample Then Exit Do
      elapsed(j) = elapsed(j - 1)
      j = j - 1
    Loop
    elapsed(j) = sample
  Next
  sheet.Cursor.X1 = previousX
  Call LogFileWrite("T-015: 100 cursor changes and VIEW refreshes; median_ms=" & _
                    Round((elapsed(49) + elapsed(50)) / 2, 3) & "; max_ms=" & Round(elapsed(99), 3))
End Sub
