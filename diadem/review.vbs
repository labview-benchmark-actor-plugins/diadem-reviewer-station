Option Explicit

' The open review, kept while review.vbs stays registered as user commands (DIAdem help, "Using User Commands"):
' what reopening it needs (P4), the last step (E2 visits tied rows in order) and a note shown while the cursor stays.
' A step's matching rows are listed once per review and filter (E6); DrsCursorCalls counts the cursor callbacks, so a
' step can tell whether its move ran one. For the E6 timing (diadem/time-steps.vbs): the steps made since the review
' opened, where the open left the cursor until the cursor leaves it, and the frame row the caption shows.
Dim DrsReviewTools, DrsReviewTdms, DrsReviewGroupCount, DrsReviewRootValues, DrsReviewCallbacks, DrsReviewShape
Dim DrsStepKey, DrsStepIndex, DrsStepX, DrsReviewNote, DrsReviewNoteX
Dim DrsStepLists, DrsStepMoving, DrsCursorCalls, DrsFileSystem, DrsStepsMade, DrsReviewOpenX, DrsShownRow
' E4: the run compared with this one, while diadem/compare.vbs shows it beside this run; Empty otherwise.
Dim DrsCompareState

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
  Dim groups, group, props, rootValues, groupCount, callbacks, i, key, number, source, description, rollback
  Set groups = Data.Root.ChannelGroups
  Call DrsRequire(Not View.Sheets.Exists("DRS Review"), DrsSessionRefusal("DRS Review already exists. Use its sheet or start a separate review session."))
  Call DrsRequire(Not View.Sheets.Exists("DRS Frame timing"), DrsSessionRefusal("DRS Frame timing already exists. Use its review or start a separate review session."))
  ' A fresh Data Portal may contain its default group without any channels.
  For i = 1 To groups.Count
    Set group = groups(i)
    Call DrsRequire(group.Channels.Count = 0, DrsSessionRefusal("Data Portal is not empty. Use an empty review session; DRS will not clear your data."))
    For Each key In Array("Frames", "Resources", "Gpu", "DettEvents", "VisaCalls", "Markers", "Uniform", "DRS Frame timing")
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
  callbacks = DrsEventLists()
  DrsReviewTdms = Empty
  Call DrsForgetSteps()
  On Error Resume Next
  Call DrsBuildReview(tdms)
  If Err.Number = 0 Then
    Call DrsReviewOpened(tdms, groupCount, rootValues, callbacks)
    Exit Sub
  End If
  number = Err.Number
  source = Err.Source
  description = Err.Description
  On Error GoTo 0
  rollback = DrsUndoOpen(groupCount, rootValues, callbacks)
  If Len(rollback) > 0 Then description = description & " Rollback incomplete: " & rollback
  Err.Raise number, source, description
End Sub

' What a station marker edit needs to close this review and open it again (P4).
Sub DrsReviewOpened(tdms, groupCount, rootValues, callbacks)
  ' The run was loaded again, so every step's list of matching rows is built again from it.
  DrsStepLists = Empty
  DrsReviewTdms = tdms
  DrsReviewGroupCount = groupCount
  Set DrsReviewRootValues = rootValues
  DrsReviewCallbacks = callbacks
  DrsReviewShape = DrsPortalShape()
End Sub

' A review opened again starts with no step's place, note, list or count, and no step moving the cursor: a step's move
' cut short, such as a script stopped inside the cursor callback, would leave DrsStepMoving set, and manual cursor moves
' would then never clear a step's note.
Sub DrsForgetSteps()
  DrsStepKey = Empty
  DrsStepIndex = Empty
  DrsStepX = Empty
  DrsStepLists = Empty
  DrsReviewNote = Empty
  DrsReviewNoteX = Empty
  DrsShownRow = Empty
  DrsReviewOpenX = Empty
  DrsStepMoving = False
  DrsStepsMade = 0
  DrsCompareState = Empty
End Sub

' diadem/launch.vbs names the station's tools folder, which holds tools/station-marker.mjs.
Sub DrsReviewSetTools(folder)
  DrsReviewTools = folder
End Sub

' What a station marker edit checks before it closes the review (P4): every group's channels in order, by name, length
' and data type, and the root properties' names and values. Values inside channels are not compared: the review's
' channels hold DRS's data, which the reopen loads again from run.tdms. Empty when a name or value cannot be read, as
' then the review's ownership cannot be proven.
Function DrsPortalShape()
  Dim groups, props, group, channel, i, j, text, values, name, value
  DrsPortalShape = Empty
  On Error Resume Next
  Set groups = Data.Root.ChannelGroups
  Set props = Data.Root.Properties
  text = props.Count & "|" & groups.Count
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  ReDim values(props.Count)
  For i = 1 To props.Count
    name = props(i).Name
    value = props(i).Value
    If Err.Number <> 0 Or IsArray(value) Then
      Err.Clear
      Exit Function
    End If
    text = text & "|P" & DrsHex(name)
    values(i) = value
  Next
  For i = 1 To groups.Count
    Set group = groups(i)
    text = text & "|G" & DrsHex(group.Name) & ":" & group.Channels.Count
    For j = 1 To group.Channels.Count
      Set channel = group.Channels(j)
      text = text & "|C" & DrsHex(channel.Name) & ":" & channel.Size & ":" & channel.DataType
    Next
    If Err.Number <> 0 Then
      Err.Clear
      Exit Function
    End If
  Next
  DrsPortalShape = Array(text, values)
End Function

Function DrsSamePortal(a, b)
  Dim i
  DrsSamePortal = False
  If Not IsArray(a) Or Not IsArray(b) Then Exit Function
  If a(0) <> b(0) Then Exit Function
  For i = 1 To UBound(a(1))
    If Not DrsSameValue(a(1)(i), b(1)(i)) Then Exit Function
  Next
  DrsSamePortal = True
End Function

' Equal values of one type, text compared exactly; NoValue equals only NoValue and NaN only NaN.
Function DrsSameValue(a, b)
  DrsSameValue = False
  If IsNull(a) Or IsNull(b) Then
    DrsSameValue = IsNull(a) And IsNull(b)
  ElseIf VarType(a) <> VarType(b) Then
    Exit Function
  ElseIf VarType(a) <> vbString And IsNumeric(a) Then
    If a = a And b = b Then DrsSameValue = (a = b) Else DrsSameValue = Not (a = a) And Not (b = b)
  Else
    DrsSameValue = (a = b)
  End If
End Function

Sub DrsRecordRollbackError(ByRef failures, number, description)
  If number <> 0 Then failures = failures & " [" & number & "] " & description
  Err.Clear
End Sub

' The review's user commands on VIEW's events: cursor, context menu shown, context menu point chosen.
Function DrsReviewEvents()
  DrsReviewEvents = Array(Array("View.Events.OnCursorChanged", "DrsCursorChanged"), _
    Array("View.Events.OnShowingContextMenu", "DrsReviewMenuShowing"), _
    Array("View.Events.OnContextMenuPointSelected", "DrsReviewMenuSelected"))
End Function

' The user command lists of those events, in the same order.
Function DrsEventLists()
  DrsEventLists = Array(View.Events.OnCursorChanged, View.Events.OnShowingContextMenu, View.Events.OnContextMenuPointSelected)
End Function

' A failed open only, when nothing else can have changed the callbacks meanwhile: restore them (cursor, context menu
' shown, context menu point chosen) as they were before removing this run's additions and restoring overwritten root
' values.
Function DrsUndoOpen(groupCount, rootValues, callbacks)
  Dim failures
  failures = ""
  On Error Resume Next
  If View.Events.OnCursorChanged <> callbacks(0) Then View.Events.OnCursorChanged = callbacks(0)
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  If View.Events.OnShowingContextMenu <> callbacks(1) Then View.Events.OnShowingContextMenu = callbacks(1)
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  If View.Events.OnContextMenuPointSelected <> callbacks(2) Then View.Events.OnContextMenuPointSelected = callbacks(2)
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  On Error GoTo 0
  Call DrsRemoveReview(groupCount, rootValues, failures)
  DrsUndoOpen = Trim(failures)
End Function

' Closes an open review, as a station marker edit does before it opens the run again (P4). Another script may have
' added user commands to VIEW's events since the review opened, so only those DRS added then (absent from the
' snapshot `callbacks`) are removed, by name, and every other entry stays, in order; DrsCallbackRefusal checked first
' that each is there at most once. Then the review's sheets, groups and root values go as in a rollback.
Function DrsCloseReview(groupCount, rootValues, callbacks)
  Dim failures, events, i, owned, count
  failures = ""
  events = DrsReviewEvents()
  For i = 0 To UBound(events)
    ' Counted before any test: under On Error Resume Next an error in an If condition runs its Then branch.
    owned = False
    count = DrsEventCommandCount(i, events(i)(1), failures)
    On Error Resume Next
    owned = (DrsCountUserCommand(callbacks(i), events(i)(1)) = 0)
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
    On Error GoTo 0
    If owned And count = 1 Then
      On Error Resume Next
      Call RemoveUserCommandFromEvent(events(i)(0), events(i)(1))
      Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
      On Error GoTo 0
      count = DrsEventCommandCount(i, events(i)(1), failures)
      If count > 0 Then failures = failures & " " & events(i)(0) & " still lists " & events(i)(1) & "."
    ElseIf owned And count > 1 Then
      failures = failures & " " & events(i)(0) & " lists " & events(i)(1) & " more than once."
    End If
  Next
  Call DrsRemoveReview(groupCount, rootValues, failures)
  DrsCloseReview = Trim(failures)
End Function

' How often event i's user command list holds command now; -1, with the error added to failures, when unreadable.
Function DrsEventCommandCount(i, command, ByRef failures)
  Dim lists, count
  count = -1
  On Error Resume Next
  lists = DrsEventLists()
  If Err.Number = 0 Then count = DrsCountUserCommand(lists(i), command)
  If Err.Number <> 0 Then count = -1
  Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  On Error GoTo 0
  DrsEventCommandCount = count
End Function

' Empty when DrsCloseReview can tell each user command DRS added to VIEW's events when the review opened, else the
' reason: a second entry of that name, which another script added, or lists DRS cannot read.
Function DrsCallbackRefusal(callbacks)
  Dim events, lists, i, failed
  DrsCallbackRefusal = ""
  events = DrsReviewEvents()
  failed = True
  On Error Resume Next
  lists = DrsEventLists()
  If Err.Number = 0 Then failed = Not IsArray(callbacks)
  Err.Clear
  On Error GoTo 0
  If failed Then
    DrsCallbackRefusal = "DRS cannot read the user commands on VIEW's events, so it cannot prove that reopening the run " & _
      "removes only its own. Open the run again with tools\open-review.ps1. Nothing was saved."
    Exit Function
  End If
  For i = 0 To UBound(events)
    If DrsCountUserCommand(callbacks(i), events(i)(1)) = 0 Then
      If DrsCountUserCommand(lists(i), events(i)(1)) > 1 Then
        DrsCallbackRefusal = events(i)(0) & " lists " & events(i)(1) & " more than once, so DRS cannot tell its own entry " & _
          "from one another script added. Saving a station marker reopens the run, and DRS removes only its own user " & _
          "commands: remove the other entry, then try again. Nothing was saved."
        Exit Function
      End If
    End If
  Next
End Function

' This run's sheets, groups and root properties, and overwritten root values restored; errors add to failures.
Sub DrsRemoveReview(groupCount, rootValues, ByRef failures)
  Dim groups, i, sheetName
  On Error Resume Next
  For Each sheetName In Array("DRS Review", "DRS Frame timing")
    If View.Sheets.Exists(sheetName) Then Call View.Sheets.Remove(sheetName)
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  Set groups = Data.Root.ChannelGroups
  For i = groups.Count To groupCount + 1 Step -1
    Call groups.Remove(i)
    Call DrsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  Call DrsRestoreRoot(rootValues, failures)
End Sub

' The root properties as rootValues holds them: others removed, changed values restored; errors add to failures.
Sub DrsRestoreRoot(rootValues, ByRef failures)
  Dim props, i, key, value, original
  On Error Resume Next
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
End Sub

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
                        "VisaCalls/Time_s", "VisaCalls/Call", "Markers/Time_s", "Markers/Label", "Markers/Kind")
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
  Call DrsBuildTiming(groups)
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
  If Not DrsHasUserCommand(View.Events.OnShowingContextMenu, "DrsReviewMenuShowing") Then
    Call AddUserCommandToEvent("View.Events.OnShowingContextMenu", "DrsReviewMenuShowing")
  End If
  If Not DrsHasUserCommand(View.Events.OnContextMenuPointSelected, "DrsReviewMenuSelected") Then
    Call AddUserCommandToEvent("View.Events.OnContextMenuPointSelected", "DrsReviewMenuSelected")
  End If
  sheet.Cursor.X1 = DrsInitialCursorX(groups, xMin, xMax, xMin)
  Call DrsCursorChanged(sheet.Cursor)
  ' The E6 timing starts here, before any step (diadem/time-steps.vbs).
  DrsReviewOpenX = sheet.Cursor.X1
  Call View.Refresh()
End Sub

' E3: the written frames' Interval_s in 40 classes of a tenth of the run's median, closed on the right, so twice the
' median, the gap threshold, is class 20's upper edge: an interval of exactly twice the median is in class 20 and not a
' gap, as Gap is more than twice. Binned here, with an overflow class above 40 tenths, not by ChnHistogram (ADR-0010).
' Every gap is a cursor stop through Previous gap / Next gap on the review sheet.
Sub DrsBuildTiming(groups)
  Dim frames, written, intervals, gaps, median, width, counts(40), n, unwritten, slow, overflow, i, v, k
  Dim group, centres, totals, edge, level, sheet, chartArea, textArea, chart, curve, text, top
  Set frames = groups("Frames")
  Set written = frames.Channels("Written")
  Set intervals = frames.Channels("Interval_s")
  Set gaps = frames.Channels("Gap")
  median = Null
  If frames.Properties.Exists("interval_median_s") Then median = frames.Properties("interval_median_s").Value
  If DrsIsValue(median) Then
    If median > 0 Then width = median / 10
  End If
  n = 0 : unwritten = 0 : slow = 0 : overflow = 0
  For k = 1 To 40
    counts(k) = 0
  Next
  For i = 1 To written.Size
    If written.Values(i) = 1 Then
      If gaps.Values(i) = 1 Then slow = slow + 1
      v = intervals.Values(i)
      If DrsIsValue(v) Then
        n = n + 1
        If Not IsEmpty(width) Then
          k = DrsIntervalClass(v, median)
          If k > 0 Then counts(k) = counts(k) + 1 Else overflow = overflow + 1
        End If
      End If
    Else
      unwritten = unwritten + 1
    End If
  Next
  Set group = groups.Add("DRS Frame timing")
  Set sheet = View.Sheets.Add("DRS Frame timing")
  sheet.TagTemporary = "drs-review/timing@1"
  Set chartArea = sheet.ActiveArea
  Set textArea = chartArea.SplitBottom("Interval summary", 0.25)
  textArea.DisplayObjType = "TextBox"
  If IsEmpty(width) Then
    text = "No interval histogram: the run has no median written-frame interval; it needs two written frames."
  Else
    Set centres = group.Channels.Add("IntervalClass_s", DataTypeChnFloat64)
    centres.UnitSymbol = "s"
    Set totals = group.Channels.Add("Count", DataTypeChnFloat64)
    top = 1
    For k = 1 To 40
      centres.Values(k) = (k - 0.5) * width
      totals.Values(k) = counts(k)
      If counts(k) > top Then top = counts(k)
    Next
    Set edge = group.Channels.Add("GapThreshold_s", DataTypeChnFloat64)
    edge.UnitSymbol = "s"
    edge.Values(1) = 2 * median
    Set level = group.Channels.Add("GapThresholdLevel", DataTypeChnFloat64)
    level.Values(1) = top
    Set chart = DrsChart(chartArea)
    Set curve = chart.Curves2D.Add(centres.GetReference(eRefTypeNameName), totals.GetReference(eRefTypeNameName))
    curve.Type = "Spike"
    Set curve = chart.Curves2D.Add(edge.GetReference(eRefTypeNameName), level.GetReference(eRefTypeNameName))
    curve.Type = "Spike"
    text = "Written-frame intervals: " & n & "; median " & Round(median * 1000, 3) & " ms; a gap is above " & _
           Round(2 * median * 1000, 3) & " ms (the tall line)." & vbCrLf & "Classes of " & Round(width * 1000, 3) & _
           " ms from 0 to " & Round(40 * width * 1000, 3) & " ms; " & overflow & " intervals above it."
  End If
  textArea.DisplayObj.Text = text & vbCrLf & "Gaps: " & unwritten & " unwritten packets, " & slow & _
    " slow written frames. Step through them with Previous gap and Next gap in the DRS Review context menu."
End Sub

' An interval's class, 1 to 40: the least k with v <= (k / 10) * median, so class k holds ((k - 1) / 10, k / 10] times
' the median and class 1 also holds 0. Class 20's edge is then 2 * median exactly as the gap rule computes it, and the
' division only estimates k, so its rounding never moves an interval across an edge. 0 for overflow: above 40 tenths.
Function DrsIntervalClass(v, median)
  Dim k
  DrsIntervalClass = 0
  If v < 0 Or v > 4 * median Then Exit Function
  k = -Int(-v / (median / 10))
  If k < 1 Then k = 1
  If k > 40 Then k = 40
  Do While k > 1
    If v > ((k - 1) / 10) * median Then Exit Do
    k = k - 1
  Loop
  Do While v > (k / 10) * median
    k = k + 1
  Loop
  DrsIntervalClass = k
End Function

' A DIAdem NoValue reads as Null; a NaN that arrives as a number compares unordered, and VBScript's > then holds.
Function DrsIsValue(value)
  DrsIsValue = False
  If IsNull(value) Or IsEmpty(value) Then Exit Function
  If VarType(value) = vbString Or Not IsNumeric(value) Then Exit Function
  DrsIsValue = (value = value)
End Function

' DIAdem 2026 raises error 211 reading a text value that holds a character outside the Basic Multilingual Plane, such as
' an emoji (seen in a native check, #55), so a name or label from the run reads as fallback instead.
Function DrsText(channel, row, fallback)
  Dim text
  On Error Resume Next
  text = "" & channel.Values(row)
  If Err.Number = 0 Then DrsText = text Else DrsText = fallback
  Err.Clear
End Function

' NI does not document the list separator, so match the whole command name between non-identifier characters.
Function DrsHasUserCommand(callbacks, command)
  DrsHasUserCommand = DrsCountUserCommand(callbacks, command) > 0
End Function

Function DrsCountUserCommand(callbacks, command)
  Dim pattern
  Set pattern = New RegExp
  pattern.Pattern = "(^|[^A-Za-z0-9_])" & command & "(?=$|[^A-Za-z0-9_])"
  pattern.IgnoreCase = True
  pattern.Global = True
  DrsCountUserCommand = pattern.Execute("" & callbacks).Count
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
  Dim packet
  Call DrsFramePlace(times, shownRows, x, packet, shown, nearest)
End Sub

' As DrsFrameRows, with packet, the number of packets at or before x, which DrsNearestWritten reuses.
Sub DrsFramePlace(times, shownRows, x, ByRef packet, ByRef shown, ByRef nearest)
  Dim lo, hi, mid, size
  size = times.Size
  lo = 1 : hi = size + 1
  Do While lo < hi
    mid = lo + (hi - lo) \ 2
    If times.Values(mid) <= x Then lo = mid + 1 Else hi = mid
  Loop
  packet = lo - 1
  shown = packet
  nearest = packet
  If lo <= size Then
    If packet = 0 Then
      nearest = lo
    ElseIf times.Values(lo) - x < x - times.Values(packet) Then
      nearest = lo
    End If
  End If
  If packet > 0 Then shown = shownRows.Values(packet)
End Sub

Function DrsIsReviewSheet(sheet)
  DrsIsReviewSheet = False
  If sheet.Name <> "DRS Review" Then Exit Function
  If VarType(sheet.TagTemporary) <> vbString Then Exit Function
  DrsIsReviewSheet = (sheet.TagTemporary = "drs-review/run@1")
End Function

Sub DrsCursorChanged(cursor)
  Dim sheet, cols, times, x, packet, row, nearest, info, image, name, fso, picture, caption, arrival, written, index, t
  DrsCursorCalls = DrsCursorCalls + 1
  Set sheet = cursor.Sheet
  If Not DrsIsReviewSheet(sheet) Then Exit Sub
  x = cursor.X1
  ' The E6 timing starts only from where the open left the cursor, never from a cursor moved away and back.
  If Not IsEmpty(DrsReviewOpenX) Then
    If x <> DrsReviewOpenX Then DrsReviewOpenX = Empty
  End If
  ' A step's own move (DrsMoveCursor) keeps its place and note; DrsMoveCursor records where the cursor came to rest.
  If Not DrsStepMoving Then
    ' A step's place holds only while the cursor stays where the step left it: once it moves away, even back to the
    ' same instant, the next step starts from the cursor again.
    If Not IsEmpty(DrsStepX) Then
      If x <> DrsStepX Then
        DrsStepKey = Empty
        DrsStepX = Empty
      End If
    End If
    ' So is a note: once the cursor leaves its instant it is gone, and does not come back with the cursor.
    If Not IsEmpty(DrsReviewNoteX) Then
      If x <> DrsReviewNoteX Then
        DrsReviewNote = Empty
        DrsReviewNoteX = Empty
      End If
    End If
  End If
  ' Each channel is looked up once and each value read once (E6).
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  Set times = cols("Time_s")
  Set picture = sheet.Areas("Frame").DisplayObj
  Set caption = sheet.Areas("Frame details").DisplayObj
  Set index = cols("FrameIndex")
  Call DrsFramePlace(times, cols("ShownRow"), x, packet, row, nearest)
  image = ""
  If row = 0 Then
    info = "No written frame at or before this cursor."
  Else
    Set fso = DrsFso()
    name = cols("Image").Values(row)
    Call DrsRequire(fso.GetFileName(name) = name And InStr(name, ":") = 0 And LCase(Right(name, 4)) = ".png", "Invalid frame filename; expected a PNG basename.")
    image = fso.BuildPath(Data.Root.Properties("lba_run_dir").Value, name)
    If Not fso.FileExists(image) Then
      picture.FileName = ""
      caption.Text = "Written frame PNG is missing. Restore the original capture folder."
      Err.Raise vbObjectError + 1515, "DRS Review", "Written frame PNG is missing. Restore the original capture folder."
    End If
    arrival = cols("ArrivalTimed").Values(row)
    If arrival = 1 Then
      arrival = "yes"
    ElseIf arrival = 0 Then
      arrival = "no"
    Else
      arrival = "unknown"
    End If
    t = times.Values(row)
    info = "Frame " & index.Values(row) & " at " & t & " s; " & _
           Round((x - t) * 1000, 3) & " ms behind cursor; arrival-timed: " & arrival
    ' Only a cursor at or after the last packet can be past the end.
    If packet = times.Size Then
      If x > times.Values(packet) Then info = info & " (past end)"
    End If
  End If
  If nearest <> row Then
    info = info & vbCrLf & "Nearest packet: " & index.Values(nearest) & _
           ", " & Round((times.Values(nearest) - x) * 1000, 3) & " ms from cursor"
    If cols("Written").Values(nearest) = 0 Then info = info & " (unwritten)"
  End If
  written = DrsNearestWritten(cols, times, x, packet, row)
  If written <> 0 And written <> row And written <> nearest Then
    info = info & vbCrLf & "Nearest written frame: " & index.Values(written) & _
           ", " & Round((times.Values(written) - x) * 1000, 3) & " ms from cursor"
  End If
  info = info & DrsTraceText(cols, times, row)
  info = info & DrsMissingCurvesText(x)
  If Not IsEmpty(DrsReviewNoteX) Then info = info & vbCrLf & DrsReviewNote
  If picture.FileName <> image Then picture.FileName = image
  caption.Text = info
  DrsShownRow = row
  sheet.Areas("Frame details").TagTemporary = x
  If Not IsEmpty(DrsCompareState) Then Call DrsCompareCursor(sheet, x)
End Sub

' One FileSystemObject for the review's callbacks.
Function DrsFso()
  If IsEmpty(DrsFileSystem) Then Set DrsFileSystem = CreateObject("Scripting.FileSystemObject")
  Set DrsFso = DrsFileSystem
End Function

' P5: the written frame nearest the cursor, the shown one or the next; a tie keeps the shown frame. packet is the number
' of packets at or before x.
Function DrsNearestWritten(cols, times, x, packet, shown)
  Dim following
  If packet = 0 Then
    following = DrsFirstWrittenRow(cols)
  Else
    following = cols("NextWrittenRow").Values(packet)
  End If
  DrsNearestWritten = shown
  If following = 0 Then Exit Function
  If shown = 0 Then
    DrsNearestWritten = following
  ElseIf times.Values(following) - x < x - times.Values(shown) Then
    DrsNearestWritten = following
  End If
End Function

' E1 and E3 at the shown frame: its interval, and the trace from it up to the next written frame, read from the
' correlation channels (FC-INDEX) rather than by scanning. A trace that LBA did not capture says so.
Function DrsTraceText(cols, times, row)
  Dim text, following, absent, first, interval
  If row = 0 Then
    DrsTraceText = vbCrLf & "Trace: none before the first written frame."
    Exit Function
  End If
  text = vbCrLf & "Interval: "
  interval = cols("Interval_s").Values(row)
  If DrsIsValue(interval) Then
    text = text & Round(interval * 1000, 3) & " ms"
    If cols("Gap").Values(row) = 1 Then text = text & " (gap: above twice the median written interval)"
  Else
    text = text & "none"
  End If
  absent = ", " & DrsRootText("absent_inputs") & ","
  following = cols("NextWrittenRow").Values(row)
  If following = 0 Then
    text = text & vbCrLf & "Trace from this frame to the end of the run: "
  Else
    text = text & vbCrLf & "Trace from this frame to the next written frame at " & times.Values(following) & " s: "
  End If
  If Not DrsHasDettTrace() Then
    text = text & "DETT not in this run, "
  Else
    text = text & cols("DettCount").Values(row) & " DETT events, "
  End If
  If InStr(absent, ", iotrace-export,") > 0 Then
    text = text & "I/O Trace not in this run, "
  Else
    text = text & cols("VisaCount").Values(row) & " I/O Trace calls, "
  End If
  text = text & cols("MarkerCount").Values(row) & " markers"
  first = cols("FirstDettRow").Values(row)
  If first > 0 Then
    With Data.Root.ChannelGroups("DettEvents").Channels
      text = text & vbCrLf & "First VI: " & DrsText(.Item("VI"), first, "(not readable in DIAdem)") & _
        " (" & DrsText(.Item("Event"), first, "not readable in DIAdem") & ")"
    End With
  End If
  first = cols("FirstVisaRow").Values(row)
  If first > 0 Then text = text & vbCrLf & "First call: " & _
    DrsText(Data.Root.ChannelGroups("VisaCalls").Channels("Call"), first, "(not readable in DIAdem)")
  DrsTraceText = text
End Function

Function DrsHasDettTrace()
  Dim props
  DrsHasDettTrace = InStr(", " & DrsRootText("absent_inputs") & ",", ", dett-det,") = 0
  If DrsHasDettTrace Then Exit Function
  If Data.Root.ChannelGroups.Exists("DettEvents") Then
    Set props = Data.Root.ChannelGroups("DettEvents").Properties
    If props.Exists("source_format") Then
      If props("source_format").Value = "text-only" Then DrsHasDettTrace = True
    End If
  End If
End Function

Function DrsRootText(name)
  DrsRootText = ""
  If Data.Root.Properties.Exists(name) Then DrsRootText = "" & Data.Root.Properties(name).Value
End Function

' The curves of a group that P1 charts and E5 lists (CURVE_CHANNELS in src/uniform.mjs).
Function DrsCurvePattern(groupName)
  If groupName = "Resources" Then DrsCurvePattern = "^(CpuPct|RamMb|DiskPct|Disk\d+(Write|Read)MBs)$" Else DrsCurvePattern = "^Gpu\d+"
End Function

' A curve's value at x, where at counts its group's samples at or before x (DrsUpperBound): the value, or Empty with
' why it has none there. run.tdms keeps a value a GPU did not report as no value, so both are "not sampled".
Function DrsCurveAt(times, at, channel, x, ByRef why)
  Dim value
  DrsCurveAt = Empty
  why = ""
  If at = 0 Then
    why = "before the first sample"
  ElseIf x > times.Values(times.Size) Then
    why = "after the last sample at " & times.Values(times.Size) & " s"
  Else
    value = channel.Values(at)
    If DrsIsValue(value) Then DrsCurveAt = value Else why = "no value at " & times.Values(at) & " s"
  End If
End Function

' P1: each curve with no value at x and why, as the E5 page (diadem/report.vbs) says it; "" when every curve has one.
Function DrsMissingCurvesText(x)
  Dim groupName, pattern, group, times, at, i, channel, why, value, text
  text = ""
  Set pattern = New RegExp
  For Each groupName In Array("Resources", "Gpu")
    If Data.Root.ChannelGroups.Exists(groupName) Then
      pattern.Pattern = DrsCurvePattern(groupName)
      Set group = Data.Root.ChannelGroups(groupName)
      Set times = group.Channels("Time_s")
      at = DrsUpperBound(times, x, True)
      For i = 1 To group.Channels.Count
        Set channel = group.Channels(i)
        If pattern.Test(channel.Name) Then
          value = DrsCurveAt(times, at, channel, x, why)
          If Len(why) > 0 Then text = text & "; " & groupName & "/" & channel.Name & " (" & why & ")"
        End If
      Next
    End If
  Next
  If Len(text) > 0 Then text = vbCrLf & "Not sampled at this cursor: " & Mid(text, 3)
  DrsMissingCurvesText = text
End Function

' The number of rows before x, or at or before it with includeEqual, in a sorted Time_s channel.
Function DrsUpperBound(times, x, includeEqual)
  Dim lo, hi, mid, t
  lo = 1 : hi = times.Size + 1
  Do While lo < hi
    mid = lo + (hi - lo) \ 2
    t = times.Values(mid)
    If t < x Or (includeEqual And t = x) Then lo = mid + 1 Else hi = mid
  Loop
  DrsUpperBound = lo - 1
End Function

Function DrsFirstWrittenRow(cols)
  DrsFirstWrittenRow = 0
  If cols("Time_s").Size = 0 Then Exit Function
  DrsFirstWrittenRow = cols("ShownRow").Values(1)
  If DrsFirstWrittenRow = 0 Then DrsFirstWrittenRow = cols("NextWrittenRow").Values(1)
End Function

Function DrsActiveReview()
  Set DrsActiveReview = View.ActiveSheet
  Call DrsRequire(DrsIsReviewSheet(DrsActiveReview), "Activate the DRS Review sheet first.")
End Function

' The open review's run.tdms, Empty when DRS did not open it; for diadem/report.vbs.
Function DrsReviewRunTdms()
  DrsReviewRunTdms = DrsReviewTdms
End Function

' P2: steps among the written frames; a tie of written packets is one frame, its last packet (ShownRow).
Function DrsStepFrame(direction)
  Dim sheet, cols, times, packet, row, x
  Set sheet = DrsActiveReview()
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  Set times = cols("Time_s")
  Select Case direction
    Case "first"
      row = DrsFirstWrittenRow(cols)
    Case "last"
      row = 0
      If times.Size > 0 Then row = cols("ShownRow").Values(times.Size)
    Case "previous", "next"
      packet = DrsUpperBound(times, sheet.Cursor.X1, True)
      If packet > 0 Then
        If direction = "next" Then row = cols("NextWrittenRow").Values(packet) Else row = cols("PrevWrittenRow").Values(packet)
      ElseIf direction = "next" Then
        row = DrsFirstWrittenRow(cols)
      Else
        row = 0
      End If
    Case Else
      Call DrsRequire(False, "Step to the first, previous, next or last written frame.")
  End Select
  If row > 0 Then x = times.Values(row)
  DrsStepFrame = DrsStepTo(sheet, "frame", row, Empty, x, direction & " written frame")
End Function

Function DrsIsOperatorTriggerCols(cols, row)
  Dim kindText, labelText
  DrsIsOperatorTriggerCols = False
  kindText = LCase(Trim(DrsText(cols("Kind"), row, "")))
  If kindText = "operator-trigger" Then
    DrsIsOperatorTriggerCols = True
    Exit Function
  End If
  If kindText = "dett-user-event" Then
    labelText = UCase(Trim(DrsText(cols("Label"), row, "")))
    If Left(labelText, 15) = "OPERATOR_START|" Or labelText = "OPERATOR_START" _
       Or Left(labelText, 14) = "OPERATOR_STOP|" Or labelText = "OPERATOR_STOP" Then
      DrsIsOperatorTriggerCols = True
    End If
  End If
End Function

Function DrsIsOperatorStartCols(cols, row)
  Dim labelText, idText
  DrsIsOperatorStartCols = False
  If Not DrsIsOperatorTriggerCols(cols, row) Then Exit Function
  labelText = UCase(Trim(DrsText(cols("Label"), row, "")))
  idText = LCase(Trim(DrsText(cols("Id"), row, "")))
  If Left(labelText, 14) = "OPERATOR_STOP|" Or labelText = "OPERATOR_STOP" Or Left(idText, 8) = "op-stop-" Then Exit Function
  DrsIsOperatorStartCols = True
End Function

Function DrsInitialCursorX(groups, xMin, xMax, defaultX)
  Dim mCols, times, i, t, fallbackX
  DrsInitialCursorX = defaultX
  If Not groups.Exists("Markers") Then Exit Function
  Set mCols = groups("Markers").Channels
  Set times = mCols("Time_s")
  If times.Size = 0 Then Exit Function
  fallbackX = Empty
  For i = 1 To times.Size
    t = times.Values(i)
    If DrsIsValue(t) Then
      If t >= xMin And t <= xMax Then
        If DrsIsOperatorStartCols(mCols, i) Then
          DrsInitialCursorX = t
          Exit Function
        End If
        If IsEmpty(fallbackX) And DrsIsOperatorTriggerCols(mCols, i) Then fallbackX = t
      End If
    End If
  Next
  If Not IsEmpty(fallbackX) Then DrsInitialCursorX = fallbackX
End Function

Function DrsStepMarker(direction)
  DrsStepMarker = DrsStepEvent(direction, "marker", "Markers", "marker", Empty, Empty)
End Function

Function DrsStepTrigger(direction)
  DrsStepTrigger = DrsStepEvent(direction, "trigger", "Markers", "operator trigger", Empty, Empty)
End Function

Function DrsStepGap(direction)
  DrsStepGap = DrsStepEvent(direction, "gap", "Frames", "gap", Empty, Empty)
End Function

' E2: Empty matches any event type or VI; a VI matches exactly.
Function DrsStepDett(direction, eventType, vi)
  If Not IsEmpty(eventType) Then Call DrsRequire(DrsIsValue(eventType), "Give the DETT event type as a number.")
  If Not IsEmpty(vi) Then Call DrsRequire(VarType(vi) = vbString, "Give the VI name as text.")
  DrsStepDett = DrsStepEvent(direction, "dett", "DettEvents", "DETT event of this type and VI", eventType, vi)
End Function

' E2: a VISA call slower than minimumDurationS seconds; a call without a duration never is.
Function DrsStepVisa(direction, minimumDurationS)
  Call DrsRequire(DrsIsValue(minimumDurationS), "Give the VISA duration in seconds as a number.")
  Call DrsRequire(minimumDurationS >= 0, "Give the VISA duration in seconds as a number.")
  DrsStepVisa = DrsStepEvent(direction, "visa", "VisaCalls", "VISA call slower than " & Round(minimumDurationS * 1000, 3) & " ms", minimumDurationS, Empty)
End Function

' Steps to the next row after the cursor, or the previous row before it, that matches. Repeating the same step from
' where it left the cursor moves one matching row on, so rows at one instant are visited in row order; a cursor moved
' away since (DrsCursorChanged) starts it from the cursor again. The matching rows come from the step's list (E6), which
' the step searches in place: a step reads no row that does not match and copies no list.
Function DrsStepEvent(direction, kind, groupName, what, a, b)
  Dim sheet, cols, times, x, key, list, index, row
  Set sheet = DrsActiveReview()
  Call DrsRequire(direction = "previous" Or direction = "next", "Step to the previous or next " & kind & ".")
  Set cols = Data.Root.ChannelGroups(groupName).Channels
  Set times = cols("Time_s")
  key = DrsStepKeyOf(kind, a, b)
  Set list = DrsStepListFor(key, kind, cols, times, a, b)
  x = sheet.Cursor.X1
  index = Empty
  If DrsStepKey = key And Not IsEmpty(DrsStepX) Then
    If x = DrsStepX Then
      If direction = "next" Then index = DrsStepIndex + 1 Else index = DrsStepIndex - 1
    End If
  End If
  If IsEmpty(index) Then
    If direction = "next" Then index = list.Bound(x, True) + 1 Else index = list.Bound(x, False)
  End If
  row = 0
  x = Empty
  If index >= 1 And index <= list.Count Then
    row = list.RowAt(index)
    x = list.TimeAt(index)
  End If
  DrsStepEvent = DrsStepTo(sheet, key, row, index, x, direction & " " & what)
End Function

Function DrsStepKeyOf(kind, a, b)
  DrsStepKeyOf = kind & vbTab & DrsKeyPart(a) & vbTab & DrsKeyPart(b)
End Function

' A filter's part of a list's key: Empty is any, text is itself, and a number is its double exactly, as
' (high * 2^26 + low) * 2^exponent, so thresholds that differ beyond the 15 digits VBScript shows never share a list.
Function DrsKeyPart(value)
  Dim m, e, sign, high, d
  If IsEmpty(value) Then
    DrsKeyPart = "*"
  ElseIf VarType(value) = vbString Then
    DrsKeyPart = "=" & value
  Else
    m = CDbl(value)
    d = m - m
    If Not (d = d) Then
      ' An infinity has no finer form.
      DrsKeyPart = "#" & m
    ElseIf m = 0 Then
      DrsKeyPart = "#0"
    Else
      sign = "+"
      If m < 0 Then
        sign = "-"
        m = -m
      End If
      e = 0
      Do While m >= 2 ^ 53
        m = m / 2
        e = e + 1
      Loop
      Do While m <> Int(m)
        m = m * 2
        e = e - 1
      Loop
      high = Int(m / 67108864)
      DrsKeyPart = "#" & sign & high & "_" & (m - high * 67108864) & "_" & e
    End If
  End If
End Function

' E6: the rows of a group that match a step, in row order, with their times, both 1-based, and Stops, how many distinct
' times they hold. A step holds its list as this one object, so a warm step searches the list in place (Bound): VBScript
' copies an array on every assignment, never an object.
Class DrsStepList
  Public Key, Size, Count, Stops, Searches
  Private rowList, timeList
  Public Sub Init(listKey, channelSize, rows, stamps, matched)
    Dim i
    Key = listKey
    Size = channelSize
    Count = matched
    rowList = rows
    timeList = stamps
    Searches = 0
    Stops = 0
    For i = 1 To matched
      If i = 1 Then
        Stops = 1
      ElseIf timeList(i) <> timeList(i - 1) Then
        Stops = Stops + 1
      End If
    Next
  End Sub
  Public Function RowAt(index)
    RowAt = rowList(index)
  End Function
  Public Function TimeAt(index)
    TimeAt = timeList(index)
  End Function
  ' The number of the list's times that are before x, or at or before it with includeEqual.
  Public Function Bound(x, includeEqual)
    Dim lo, hi, middle, t
    Searches = Searches + 1
    lo = 1
    hi = Count + 1
    Do While lo < hi
      middle = lo + (hi - lo) \ 2
      t = timeList(middle)
      If t < x Or (includeEqual And t = x) Then lo = middle + 1 Else hi = middle
    Loop
    Bound = lo - 1
  End Function
End Class

' E6: the step's list, made once per review and filter, reading each channel in one block where DIAdem allows; a review
' channel whose length changed gets a new one. Values edited by hand in an open review are not followed until it is
' opened again.
Function DrsStepListFor(key, kind, cols, times, a, b)
  Dim i, size, limit, found, list, rows, stamps, count, timeBlock, firstBlock, viBlock, c1, c2, row, v, matched
  size = times.Size
  found = -1
  If IsArray(DrsStepLists) Then
    For i = 0 To UBound(DrsStepLists)
      If DrsStepLists(i).Key = key Then found = i
    Next
  End If
  If found >= 0 Then
    If DrsStepLists(found).Size = size Then Set list = DrsStepLists(found)
  End If
  If IsEmpty(list) Then
    ' The place of a step in an older list of this key means nothing in the new one.
    If DrsStepKey = key Then
      DrsStepKey = Empty
      DrsStepX = Empty
    End If
    Select Case kind
      Case "gap"
        Set c1 = cols("Gap")
      Case "visa"
        Set c1 = cols("Duration_s")
      Case "dett"
        Set c1 = cols("EventType")
        Set c2 = cols("VI")
    End Select
    ReDim rows(size)
    ReDim stamps(size)
    count = 0
    ' A VI holding a character DIAdem cannot read is read as no VI (DrsText), so such a VI matches no row. A VI read in
    ' a block is text as DrsText reads it row by row, so NoValue or an empty value is the empty VI either way.
    limit = size
    If kind = "dett" And Not IsEmpty(b) Then
      If DrsHasSurrogate(b) Then limit = 0
    End If
    timeBlock = DrsBlock(times, limit)
    If kind = "gap" Or kind = "visa" Or (kind = "dett" And Not IsEmpty(a)) Then firstBlock = DrsBlock(c1, limit)
    If kind = "dett" And Not IsEmpty(b) Then viBlock = DrsBlock(c2, limit)
    For row = 1 To limit
      matched = True
      If kind = "gap" Or kind = "visa" Or (kind = "dett" And Not IsEmpty(a)) Then
        If IsArray(firstBlock) Then v = firstBlock(LBound(firstBlock) + row - 1) Else v = c1.Values(row)
        matched = DrsFirstMatches(kind, v, a)
      End If
      If matched And kind = "trigger" Then
        matched = DrsIsOperatorTriggerCols(cols, row)
      End If
      If matched And kind = "dett" Then
        If Not IsEmpty(b) Then
          If IsArray(viBlock) Then v = "" & viBlock(LBound(viBlock) + row - 1) Else v = DrsText(c2, row, Null)
          matched = DrsViMatches(v, b)
        End If
      End If
      If matched Then
        count = count + 1
        rows(count) = row
        If IsArray(timeBlock) Then stamps(count) = timeBlock(LBound(timeBlock) + row - 1) Else stamps(count) = times.Values(row)
      End If
    Next
    ReDim Preserve rows(count)
    ReDim Preserve stamps(count)
    Set list = New DrsStepList
    Call list.Init(key, size, rows, stamps, count)
    ' A few lists are kept; a review rarely steps through more filters than that, and one dropped is made again if needed.
    If found >= 0 Then
      Set DrsStepLists(found) = list
    ElseIf Not IsArray(DrsStepLists) Then
      DrsStepLists = Array(list)
    ElseIf UBound(DrsStepLists) >= 15 Then
      For i = 0 To UBound(DrsStepLists) - 1
        Set DrsStepLists(i) = DrsStepLists(i + 1)
      Next
      Set DrsStepLists(UBound(DrsStepLists)) = list
    Else
      ReDim Preserve DrsStepLists(UBound(DrsStepLists) + 1)
      Set DrsStepLists(UBound(DrsStepLists)) = list
    End If
  End If
  Set DrsStepListFor = list
End Function

' E6: count values of a channel from its first row in one call (DIAdem help, "Method: GetValuesBlock"), or Empty when
' DIAdem does not give them so, such as text it cannot read; the caller then reads row by row.
Function DrsBlock(channel, count)
  Dim block, failed
  DrsBlock = Empty
  If count < 1 Then Exit Function
  On Error Resume Next
  block = channel.GetValuesBlock(1, count)
  failed = (Err.Number <> 0)
  Err.Clear
  On Error GoTo 0
  If failed Then Exit Function
  If Not IsArray(block) Then Exit Function
  If UBound(block) - LBound(block) + 1 <> count Then Exit Function
  DrsBlock = block
End Function

Function DrsHasSurrogate(text)
  Dim i, unit
  DrsHasSurrogate = False
  For i = 1 To Len(text)
    unit = AscW(Mid(text, i, 1)) And &HFFFF&
    If unit >= &HD800& And unit <= &HDFFF& Then
      DrsHasSurrogate = True
      Exit Function
    End If
  Next
End Function

' A gap is Gap = 1, a slower VISA call has a duration above a, and a DETT event has type a; NoValue and NaN match none.
Function DrsFirstMatches(kind, v, a)
  DrsFirstMatches = False
  If Not DrsIsValue(v) Then Exit Function
  Select Case kind
    Case "gap"
      DrsFirstMatches = (v = 1)
    Case "visa"
      DrsFirstMatches = (v > a)
    Case "dett"
      DrsFirstMatches = (v = a)
  End Select
End Function

' A VI that DIAdem cannot read (Null from DrsText) matches no VI, not even an empty one.
Function DrsViMatches(v, b)
  DrsViMatches = False
  If IsNull(v) Or IsEmpty(v) Then Exit Function
  DrsViMatches = (StrComp("" & v, b, vbBinaryCompare) = 0)
End Function

' Moves the one crosshair cursor to x, so the picture, caption and every chart follow; at a boundary (row 0) it stays.
' index is the row's place in the step's list.
Function DrsStepTo(sheet, key, row, index, x, what)
  DrsStepsMade = DrsStepsMade + 1
  If row = 0 Then
    Call DrsShowNote(sheet, "No " & what & "; the cursor stays.")
    DrsStepTo = 0
    Exit Function
  End If
  DrsStepKey = key
  DrsStepIndex = index
  Call DrsMoveCursor(sheet, x, "Stepped to the " & what & ", row " & row & ".", True)
  DrsStepTo = row
End Function

' The note stays in the caption until the cursor moves; DrsCursorChanged then clears it.
Sub DrsShowNote(sheet, note)
  Call DrsMoveCursor(sheet, Empty, note, False)
End Sub

' E6: one step updates the review once, and VIEW redraws only what changes: the cursor, the picture and the caption,
' as they change. A step calls no View.Refresh and leaves AutoRefresh as it is: on the laptop's real run, a Refresh of
' the review layout, or turning AutoRefresh back on, redrew all of it in about 0.8 s, against under 0.1 s for a step
' (#77). The cursor callback runs once: from the move, or here when the cursor did not move or VIEW did not call it.
' x Empty leaves the cursor where it is; stepped keeps the step's place at the cursor's new instant.
Sub DrsMoveCursor(sheet, x, note, stepped)
  Dim calls, failure, source, description
  calls = DrsCursorCalls
  DrsReviewNote = note
  If IsEmpty(x) Then DrsReviewNoteX = sheet.Cursor.X1 Else DrsReviewNoteX = x
  On Error Resume Next
  DrsStepMoving = True
  If Not IsEmpty(x) Then sheet.Cursor.X1 = x
  If Err.Number = 0 And DrsCursorCalls = calls Then Call DrsCursorChanged(sheet.Cursor)
  DrsStepMoving = False
  If Err.Number = 0 Then
    DrsReviewNoteX = sheet.Cursor.X1
    If stepped Then DrsStepX = DrsReviewNoteX
  End If
  failure = Err.Number
  source = Err.Source
  description = Err.Description
  On Error GoTo 0
  If failure <> 0 Then
    ' A step that did not finish leaves no place to continue from and no note.
    DrsStepKey = Empty
    DrsStepX = Empty
    DrsReviewNote = Empty
    DrsReviewNoteX = Empty
    Err.Raise failure, source, description
  End If
End Sub

' E7 cursor.set (#55, diadem/agent-bridge.vbs): moves the cursor as the operator's move does, so the caption and picture
' follow and a step after it starts from the cursor, even at the instant where the last step left it.
Sub DrsSetCursor(x)
  Dim sheet, calls
  Set sheet = DrsActiveReview()
  Call DrsRequire(DrsIsValue(x), "Give the cursor's instant in seconds as a number.")
  DrsStepKey = Empty
  DrsStepIndex = Empty
  DrsStepX = Empty
  calls = DrsCursorCalls
  sheet.Cursor.X1 = x
  If DrsCursorCalls = calls Then Call DrsCursorChanged(sheet.Cursor)
End Sub

Sub DrsReviewMenuShowing(area, points)
  Dim entry, id, point
  If Not DrsIsReviewSheet(area.Sheet) Then Exit Sub
  id = 22000
  For Each entry In DrsMenuEntries(area.Sheet)
    Do While id >= 1
      If Not points.IsIDUsed(id) Then Exit Do
      id = id - 1
    Loop
    Call DrsRequire(id >= 1, "Cannot add the DRS Review commands: no free context-menu ID.")
    Set point = points.Add(entry(0), id)
    point.Tag = "drs-review/" & entry(1)
    id = id - 1
  Next
End Sub

Function DrsMenuEntries(sheet)
  Dim entries, cols, times, x, row, label, kind, id
  entries = Array(Array("First written frame", "frame:first"), Array("Previous written frame", "frame:previous"), _
    Array("Next written frame", "frame:next"), Array("Last written frame", "frame:last"), _
    Array("Previous marker", "marker:previous"), Array("Next marker", "marker:next"), _
    Array("Previous operator trigger", "trigger:previous"), Array("Next operator trigger", "trigger:next"), _
    Array("Previous gap", "gap:previous"), Array("Next gap", "gap:next"), _
    Array("Previous DETT event of a type or VI...", "dett:previous"), Array("Next DETT event of a type or VI...", "dett:next"), _
    Array("Previous VISA call slower than...", "visa:previous"), Array("Next VISA call slower than...", "visa:next"), _
    Array("Add station marker at cursor...", "marker-add"), Array("Report at cursor", "report-cursor"), _
    Array("Report clip between two markers...", "report-clip"))
  Set cols = Data.Root.ChannelGroups("Markers").Channels
  Set times = cols("Time_s")
  x = sheet.Cursor.X1
  ' A station marker's instant is kept in whole nanoseconds, so one at the cursor is within a microsecond of it.
  row = DrsUpperBound(times, x - 0.000001, False) + 1
  Do While row <= times.Size
    If times.Values(row) > x + 0.000001 Then Exit Do
    ' A Kind or Id DIAdem cannot read gives no Remove entry; VBScript's And would read both, so the checks nest.
    kind = DrsText(cols("Kind"), row, Null)
    If Not IsNull(kind) Then
      If kind = "station-marker" Then
        id = DrsText(cols("Id"), row, Null)
        If Not IsNull(id) Then
          If Len(id) > 0 Then
            ReDim Preserve entries(UBound(entries) + 1)
            label = DrsText(cols("Label"), row, Null)
            If IsNull(label) Then label = "Remove station marker (label not readable in DIAdem)" Else label = "Remove station marker '" & label & "'"
            entries(UBound(entries)) = Array(label, "marker-remove:" & id)
          End If
        End If
      End If
    End If
    row = row + 1
  Loop
  DrsMenuEntries = entries
End Function

' A failing command shows its reason: DIAdem only logs an error raised in an event handler.
Sub DrsReviewMenuSelected(area, point)
  Const prefix = "drs-review/"
  Dim message
  If Not DrsIsReviewSheet(area.Sheet) Then Exit Sub
  If VarType(point.Tag) <> vbString Then Exit Sub
  If Left(point.Tag, Len(prefix)) <> prefix Then Exit Sub
  On Error Resume Next
  Call DrsReviewMenuRun(area.Sheet, Mid(point.Tag, Len(prefix) + 1))
  If Err.Number = 0 Then Exit Sub
  message = Err.Description
  On Error GoTo 0
  Call MsgBoxDisp(message, "MB_OK", "MsgTypeWarning")
End Sub

Sub DrsReviewMenuRun(sheet, tag)
  Dim kind, arg, answer, defaults
  kind = tag
  arg = ""
  If InStr(tag, ":") > 0 Then
    kind = Left(tag, InStr(tag, ":") - 1)
    arg = Mid(tag, InStr(tag, ":") + 1)
  End If
  Select Case kind
    Case "frame"
      Call DrsStepFrame(arg)
    Case "marker"
      Call DrsStepMarker(arg)
    Case "trigger"
      Call DrsStepTrigger(arg)
    Case "gap"
      Call DrsStepGap(arg)
    Case "dett"
      defaults = DrsDettDefaults(sheet)
      answer = InputBoxDisp(Array("DETT event type number (empty: any)", "VI (empty: any)"), "DRS Review: " & arg & " DETT event", defaults)
      If IsNull(answer) Then Exit Sub
      Call DrsStepDett(arg, DrsParseInput(answer(0), True), DrsEmptyAsAny(answer(1)))
    Case "visa"
      answer = InputBoxDisp("Slower than (ms)", "DRS Review: " & arg & " slow VISA call", "100")
      If IsNull(answer) Then Exit Sub
      answer = DrsParseInput(answer, False)
      Call DrsRequire(Not IsEmpty(answer), "Give the VISA duration in ms, such as 12.5.")
      Call DrsStepVisa(arg, answer / 1000)
    Case "marker-add"
      answer = InputBoxDisp("Label (at most 80 characters)", "DRS Review: add station marker at the cursor", "")
      If IsNull(answer) Then Exit Sub
      Call DrsAddStationMarker(answer)
    Case "marker-remove"
      Call DrsRemoveStationMarker(arg)
    ' E5 and P7 are in diadem/report.vbs, registered with this file.
    Case "report-cursor"
      Call DrsReportCursorCommand()
    Case "report-clip"
      Call DrsReportClipCommand(sheet)
  End Select
End Sub

' The type and VI of the first DETT event at the shown frame, to search for more like it.
Function DrsDettDefaults(sheet)
  Dim cols, packet, row, first, events
  DrsDettDefaults = Array("", "")
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  packet = DrsUpperBound(cols("Time_s"), sheet.Cursor.X1, True)
  If packet = 0 Then Exit Function
  row = cols("ShownRow").Values(packet)
  If row = 0 Then Exit Function
  first = cols("FirstDettRow").Values(row)
  If first < 1 Then Exit Function
  Set events = Data.Root.ChannelGroups("DettEvents").Channels
  DrsDettDefaults = Array("" & events("EventType").Values(first), DrsText(events("VI"), first, ""))
End Function

Function DrsEmptyAsAny(text)
  If Len(text) = 0 Then DrsEmptyAsAny = Empty Else DrsEmptyAsAny = text
End Function

' Reads a number typed with either decimal separator, whatever DIAdem's locale; empty is Empty.
Function DrsParseInput(text, wholeNumber)
  Dim pattern, match, value
  DrsParseInput = Empty
  If Len(Trim(text)) = 0 Then Exit Function
  Set pattern = New RegExp
  If wholeNumber Then pattern.Pattern = "^\s*(-?)(\d{1,10})()\s*$" Else pattern.Pattern = "^\s*()(\d{1,12})(?:[.,](\d{1,9}))?\s*$"
  Call DrsRequire(pattern.Test(text), "Give a number such as 12 or 12.5.")
  Set match = pattern.Execute(text)(0)
  value = CDbl(match.SubMatches(1))
  If Len(match.SubMatches(2)) > 0 Then value = value + CDbl(match.SubMatches(2)) / 10 ^ Len(match.SubMatches(2))
  If match.SubMatches(0) = "-" Then value = -value
  DrsParseInput = value
End Function

' P4 (ADR-0008, decision 3): a station marker at the cursor, in the station sidecar only; the run folder is never
' written (DRS-REQ-014).
Function DrsAddStationMarker(label)
  Dim sheet, x
  Set sheet = DrsActiveReview()
  Call DrsRequire(VarType(label) = vbString, "Give the station marker label as text.")
  Call DrsRequire(DrsReadableText(label), "A station marker label must be plain text that DIAdem 2026 can read, " & _
    "without a character such as an emoji; nothing was saved.")
  Call DrsRequire(DrsCodePoints(label) <= 80, "A station marker label has at most 80 characters; nothing was saved.")
  x = sheet.Cursor.X1
  Call DrsRequire(x >= -86400 And x <= 86400, "A station marker must be within a day of the run's first frame; nothing was saved.")
  DrsAddStationMarker = DrsEditStationMarkers(x, "add --instant-ns=" & CStr(Round(x * 1000000000)) & _
    " --label-hex=" & DrsHex(label), "Station marker added at the cursor.")
End Function

Function DrsRemoveStationMarker(id)
  Dim sheet
  Set sheet = DrsActiveReview()
  Call DrsRequire(VarType(id) = vbString, "Give the id of the station marker to remove.")
  Call DrsRequire(Len(id) > 0, "Give the id of the station marker to remove.")
  DrsRemoveStationMarker = DrsEditStationMarkers(sheet.Cursor.X1, "remove --id-hex=" & DrsHex(id), "Station marker removed.")
End Function

' Only tools/station-marker.mjs writes the sidecar and converts the run again. DIAdem keeps the loaded run.tdms open,
' so the review closes first, then opens the converted run at the same cursor. It closes only while the Data Portal
' and root properties hold just this review, so no data of the operator's is removed.
Function DrsEditStationMarkers(x, args, done)
  Dim fso, tdms, stationRunDir, runFolder, result, command, code, outcome, failures, message, sheet, shape, offset, refusal
  Dim script, places, started, unread, undeleted
  Call DrsRequire(Not IsEmpty(DrsReviewTdms), "This review was not opened by DRS. Open the run with tools\open-review.ps1.")
  Call DrsRequire(IsEmpty(DrsCompareState), "Station markers are not edited while two runs are compared. Open the run " & _
    "with tools\open-review.ps1 without -CompareRunFolder to add or remove one. Nothing was saved.")
  Call DrsRequire(Len("" & DrsReviewTools) > 0, "Station markers need the station's tools folder. Open the run with tools\open-review.ps1.")
  shape = DrsPortalShape()
  Call DrsRequire(IsArray(shape) And IsArray(DrsReviewShape), "DRS cannot read every name and root property value in the Data Portal " & _
    "(DIAdem 2026 does not read text with a character such as an emoji), so it cannot prove that reopening the run removes only " & _
    "the review's data. Remove such a name or value you added, or keep your data elsewhere and open the run again with " & _
    "tools\open-review.ps1. Nothing was saved.")
  Call DrsRequire(DrsSamePortal(shape, DrsReviewShape), "The Data Portal changed since the review opened: a group, a channel " & _
    "(its name, length or data type) or a root property (its name or value). Saving a station marker reopens the run, and " & _
    "DRS will not remove your data: keep it elsewhere, then open the run again with tools\open-review.ps1. Nothing was saved.")
  refusal = DrsCallbackRefusal(DrsReviewCallbacks)
  Call DrsRequire(Len(refusal) = 0, refusal)
  Set fso = CreateObject("Scripting.FileSystemObject")
  tdms = DrsReviewTdms
  stationRunDir = fso.GetParentFolderName(tdms)
  runFolder = "" & Data.Root.Properties("lba_run_dir").Value
  Call DrsRequire(StrComp(fso.GetFileName(stationRunDir), fso.GetFileName(runFolder), vbTextCompare) = 0, _
    "This review's run.tdms is not in the station's folder for its run. Open the run with tools\open-review.ps1.")
  ' A run converted with the operator's UTC offset (ADR-0005) is converted again with it; any other run without one.
  offset = ""
  If DrsRootText("utc_offset_source") = "operator" Then
    offset = DrsUtcOffsetText(Data.Root.Properties("utc_offset_minutes").Value)
    Call DrsRequire(Len(offset) > 0, "This run's recorded UTC offset is not a whole number of minutes from -12:00 to +14:00, " & _
      "so the run cannot be converted again with it. Open the run again with tools\open-review.ps1. Nothing was saved.")
    offset = " --utc-offset=" & offset
  End If
  script = fso.BuildPath(DrsReviewTools, "station-marker.mjs")
  places = " --run-folder " & DrsArg(runFolder) & " --station-root " & DrsArg(fso.GetParentFolderName(stationRunDir))
  result = DrsResultFile(fso, script, places, fso.GetParentFolderName(stationRunDir))
  command = """node"" " & DrsArg(script) & " " & args & offset & places & " --result " & DrsArg(result)
  failures = DrsCloseReview(DrsReviewGroupCount, DrsReviewRootValues, DrsReviewCallbacks)
  DrsReviewTdms = Empty
  Call DrsRequire(Len(failures) = 0, "The review could not be closed to save the station marker; nothing was saved. " & _
    "Close DIAdem without saving and open the run again. " & failures)
  ' Once the review is closed, nothing here raises before it opens again at the cursor.
  On Error Resume Next
  code = DrsRunNode(command)
  If Err.Number <> 0 Then started = DrsClause(Err.Description)
  Err.Clear
  outcome = DrsReadResult(fso, result)
  If Err.Number <> 0 Then unread = DrsClause(Err.Description)
  Err.Clear
  Call DrsDeleteResult(fso, result)
  If Err.Number <> 0 Then undeleted = " DRS could not delete its result file " & result & ": " & DrsClause(Err.Description) & "."
  On Error GoTo 0
  If Len(started) > 0 Then
    outcome = Array("failed", "", "Node.js could not be started from DIAdem: " & started & ". Check that Node.js 24 or later " & _
      "is on PATH. Nothing was saved; the run was opened again as it was.")
  ElseIf Len(unread) > 0 Then
    outcome = Array("failed", "", "DRS could not read the station marker step's result file " & result & ": " & unread & _
      ". " & DrsMaybeSaved())
  ElseIf IsEmpty(outcome) Then
    outcome = Array("failed", "", DrsNoResult(code, result))
  ElseIf code <> 0 And outcome(0) = "ok" Then
    outcome(0) = "failed"
    outcome(2) = "The station marker step reported the change saved but ended with exit code " & code & "." & _
      " Close DIAdem without saving and open the run again with tools\open-review.ps1."
  End If
  Call DrsOpenReview(tdms)
  Set sheet = DrsActiveReview()
  sheet.Cursor.X1 = x
  If outcome(0) = "ok" Then message = done & undeleted Else message = outcome(2) & undeleted
  Call DrsShowNote(sheet, message)
  If outcome(0) <> "ok" Then Err.Raise vbObjectError + 1515, "DRS Review", message
  DrsEditStationMarkers = outcome(1)
End Function

' NI KB "How Can I Execute an External Program from a NI DIAdem Script?" (docs/architecture/
' diadem-python-integration.md, section 7): WScript.Shell Run, waiting, without a window. Node.js must be on PATH.
Function DrsRunNode(command)
  DrsRunNode = CreateObject("WScript.Shell").Run(command, 0, True)
End Function

' A step that ran but gave no readable result may still have saved the change.
Function DrsMaybeSaved()
  DrsMaybeSaved = "The change may have been saved: check the station markers at the cursor before you try again."
End Function

' Where tools/station-marker.mjs writes its result, chosen before the review closes: a new file in the first of the
' temporary folder, %LOCALAPPDATA% and the station root's parent folder that the tool's check-result accepts, so
' outside the run folder, any LBA run and the station root, and writable. When none is, or Node.js cannot check, it
' raises the reason, so the review stays open and nothing is saved.
Function DrsResultFile(fso, script, places, stationRoot)
  Dim folder, seen, file, code, started, reason, tried
  Set seen = CreateObject("Scripting.Dictionary")
  seen.CompareMode = vbTextCompare
  tried = ""
  For Each folder In Array(DrsTempFolder(fso), CreateObject("WScript.Shell").Environment("Process")("LOCALAPPDATA"), _
                           fso.GetParentFolderName(stationRoot))
    If Len(folder) > 0 Then
      folder = fso.GetAbsolutePathName(folder)
      If Not seen.Exists(folder) Then
        seen.Add folder, True
        file = fso.BuildPath(folder, "drs-station-marker-" & fso.GetTempName())
        started = ""
        On Error Resume Next
        code = DrsRunNode("""node"" " & DrsArg(script) & " check-result" & places & " --result " & DrsArg(file))
        If Err.Number <> 0 Then started = DrsClause(Err.Description)
        On Error GoTo 0
        Call DrsRequire(Len(started) = 0, "Node.js could not be started from DIAdem: " & started & _
          ". Check that Node.js 24 or later is on PATH. Nothing was saved.")
        If code = 0 Then
          DrsResultFile = file
          Exit Function
        End If
        reason = DrsResultReason(code)
        Call DrsRequire(Len(reason) > 0, "tools\station-marker.mjs could not check where to write its result (exit code " & code & _
          "). Check that Node.js 24 or later is on PATH. Nothing was saved.")
        If Len(tried) > 0 Then tried = tried & ";"
        tried = tried & " " & file & " " & reason
      End If
    End If
  Next
  Err.Raise vbObjectError + 1515, "DRS Review", "DRS found no folder for the station marker step's result outside the run " & _
    "folder, any LBA run and the station root:" & tried & ". Set TEMP to a folder outside them. Nothing was saved."
End Function

Function DrsTempFolder(fso)
  On Error Resume Next
  DrsTempFolder = ""
  DrsTempFolder = fso.GetSpecialFolder(2).Path
  Err.Clear
End Function

' The reason of a --result that tools/station-marker.mjs refused, from its exit code (RESULT_EXIT, 64 to 71, outside
' the codes Node.js exits with itself, #78); "" for another code.
Function DrsResultReason(code)
  DrsResultReason = ""
  Select Case code
    Case 65
      DrsResultReason = "is in the LBA run folder"
    Case 66
      DrsResultReason = "is in an LBA run folder"
    Case 67
      DrsResultReason = "is in the station root"
    Case 68
      DrsResultReason = "is in a folder that does not exist"
    Case 69
      DrsResultReason = "is a link or a folder"
    Case 70
      DrsResultReason = "is in a folder where no file can be written"
  End Select
End Function

' Why the station marker step wrote no result, from its exit code. Only a refused --result saved nothing; any other
' code, a Node.js failure such as 5 included, may come after the edit was saved.
Function DrsNoResult(code, file)
  Dim reason
  reason = DrsResultReason(code)
  If Len(reason) > 0 Then
    DrsNoResult = "The station marker step refused its result file " & file & ", which " & reason & _
      "; nothing was saved, and the run was opened again as it was."
  ElseIf code = 71 Then
    DrsNoResult = "The station marker step ran, but its result file " & file & " changed meanwhile, so it wrote none. " & DrsMaybeSaved()
  Else
    DrsNoResult = "The station marker step gave no result (exit code " & code & "). " & DrsMaybeSaved()
  End If
End Function

' An error description as a clause, without its closing full stop.
Function DrsClause(text)
  DrsClause = Trim(text)
  Do While Right(DrsClause, 1) = "."
    DrsClause = Left(DrsClause, Len(DrsClause) - 1)
  Loop
End Function

' tools/station-marker.mjs writes status, marker id and message as lines of UTF-16 text; Empty when it wrote none.
Function DrsReadResult(fso, file)
  Dim stream, lines
  DrsReadResult = Empty
  If Not fso.FileExists(file) Then Exit Function
  Set stream = fso.OpenTextFile(file, 1, False, -1)
  lines = Split(stream.ReadAll(), vbCrLf)
  stream.Close
  If UBound(lines) >= 2 Then DrsReadResult = Array(lines(0), lines(1), lines(2))
End Function

Sub DrsDeleteResult(fso, file)
  If fso.FileExists(file) Then Call fso.DeleteFile(file)
End Sub

' The operator's UTC offset as +hh:mm or -hh:mm, as tools/station-marker.mjs takes it; "" for anything but a whole
' number of minutes from -12:00 to +14:00.
Function DrsUtcOffsetText(minutes)
  Dim size
  DrsUtcOffsetText = ""
  If Not DrsIsValue(minutes) Then Exit Function
  If minutes <> Int(minutes) Then Exit Function
  If minutes < -720 Or minutes > 840 Then Exit Function
  size = Abs(minutes)
  If minutes < 0 Then DrsUtcOffsetText = "-" Else DrsUtcOffsetText = "+"
  DrsUtcOffsetText = DrsUtcOffsetText & Right("0" & Int(size / 60), 2) & ":" & Right("0" & (size - 60 * Int(size / 60)), 2)
End Function

' A trailing backslash would escape the closing quote of a command-line argument.
Function DrsArg(path)
  If Right(path, 1) = "\" Then DrsArg = """" & path & ".""" Else DrsArg = """" & path & """"
End Function

' Text crosses the command line as UTF-16 code units, four hex digits each, so no quoting or code page applies.
Function DrsHex(text)
  Dim i
  DrsHex = ""
  For i = 1 To Len(text)
    DrsHex = DrsHex & Right("000" & Hex(AscW(Mid(text, i, 1)) And &HFFFF&), 4)
  Next
End Function

' DIAdem 2026 does not read back a text value with a character outside the Basic Multilingual Plane (#55). The label
' check in DrsAddStationMarker gives the reason of UNREADABLE_LABEL in src/convert.mjs before the review closes.
Function DrsReadableText(text)
  Dim i
  DrsReadableText = True
  For i = 1 To Len(text)
    If (AscW(Mid(text, i, 1)) And &HF800&) = &HD800& Then
      DrsReadableText = False
      Exit Function
    End If
  Next
End Function

' Characters as the converter counts them: a surrogate pair is one.
Function DrsCodePoints(text)
  Dim i, unit
  DrsCodePoints = 0
  i = 1
  Do While i <= Len(text)
    unit = AscW(Mid(text, i, 1)) And &HFFFF&
    If unit >= &HD800& And unit <= &HDBFF& And i < Len(text) Then
      unit = AscW(Mid(text, i + 1, 1)) And &HFFFF&
      If unit >= &HDC00& And unit <= &HDFFF& Then i = i + 1
    End If
    DrsCodePoints = DrsCodePoints + 1
    i = i + 1
  Loop
End Function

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

' The median and maximum of the first count samples, in ms.
Function DrsTimeStats(samples, count)
  Dim sorted(), i, j, value
  If count = 0 Then
    DrsTimeStats = "median_ms=none; max_ms=none"
    Exit Function
  End If
  ReDim sorted(count - 1)
  For i = 0 To count - 1
    value = samples(i)
    j = i
    Do While j > 0
      If sorted(j - 1) <= value Then Exit Do
      sorted(j) = sorted(j - 1)
      j = j - 1
    Loop
    sorted(j) = value
  Next
  If count Mod 2 = 1 Then
    value = sorted(count \ 2)
  Else
    value = (sorted(count \ 2 - 1) + sorted(count \ 2)) / 2
  End If
  DrsTimeStats = "median_ms=" & Round(value, 3) & "; max_ms=" & Round(sorted(count - 1), 3)
End Function
