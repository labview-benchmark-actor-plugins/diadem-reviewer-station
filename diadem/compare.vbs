Option Explicit
' E4, compare runs (ADR-0009, decision 2): a second converted run, run B, opened beside the review of run A and aligned
' on an anchor both runs hold, which tools/drs-entry.mjs found in each run (src/compare.mjs) before DIAdem was
' contacted. Each run's aligned time is a new channel, AlignedTime_s = Time_s - its anchor, made with DIAdem's ChnOffset
' ("free offset"); Time_s is never changed. At cursor x on run A's time, the aligned cursor is x - run A's anchor, and
' each run shows its last written frame at or before it (P1), as src/compare.mjs frameAt and alignedFrame select it:
' run A by the review's own lookup on Time_s at x, run B with its frames moved onto run A's time in whole nanoseconds.
' Registered as user commands by diadem/launch.vbs, beside diadem/review.vbs, whose globals and helpers it uses.

' What the cursor callback shows, for automation readback: the aligned cursor, then each run's state ("before-first",
' "frame" or "after-last") and shown frame row (0 when none), run A first.
Dim DrsCompareShown

Const DrsCompareGroup = "DRS Compare run B"

' Opens run B beside the open review of run A. A refusal raises; diadem/launch.vbs then closes the whole review.
Sub DrsCompareOpen(tdms, anchorA, anchorB, label)
  Dim groups, sheet, frameA, frameB, countBefore, rootValues, props, i, runDirB, failures, area, onA
  DrsCompareShown = Empty
  Call DrsRequire(Not IsEmpty(DrsReviewTdms), "Open run A's review with tools\open-review.ps1 before comparing it.")
  Call DrsRequire(View.Sheets.Exists("DRS Review"), "Open run A's review with tools\open-review.ps1 before comparing it.")
  Set sheet = View.Sheets("DRS Review")
  Call DrsRequire(DrsIsReviewSheet(sheet), "Open run A's review with tools\open-review.ps1 before comparing it.")
  Call DrsRequire(IsEmpty(DrsCompareState), "Two runs are already compared in this review. Open run A again to compare another run.")
  Call DrsRequire(StrComp("" & tdms, "" & DrsReviewTdms, vbTextCompare) <> 0, "Run B is run A. Compare two different runs.")
  Call DrsRequire(DrsIsValue(anchorA) And DrsIsValue(anchorB), "The anchor instants are not numbers. Open the runs with tools\open-review.ps1.")
  Call DrsRequire(Len("" & label) > 0, "The anchor has no name. Open the runs with tools\open-review.ps1.")
  Call DrsCheckRun(tdms)
  runDirB = DrsCompareRunDir(tdms)

  Set groups = Data.Root.ChannelGroups
  Set frameA = groups("Frames")
  countBefore = groups.Count
  Set props = Data.Root.Properties
  Set rootValues = CreateObject("Scripting.Dictionary")
  rootValues.CompareMode = vbTextCompare
  For i = 1 To props.Count
    rootValues(props(i).Name) = props(i).Value
  Next
  ' Loading run B adds its groups after run A's and writes its root properties over run A's, which are restored: the
  ' review reads run A's capture folder from them. Only run B's frames are kept.
  Call DataFileLoad(tdms, "TDMS", "Load")
  failures = ""
  Call DrsRestoreRoot(rootValues, failures)
  Call DrsRequire(Len(failures) = 0, "Run A's root properties could not be restored after run B was loaded: " & failures)
  Set frameB = Nothing
  For i = groups.Count To countBefore + 1 Step -1
    If frameB Is Nothing And DrsCompareHasChannel(groups(i), "ShownRow") Then
      Set frameB = groups(i)
    Else
      Call groups.Remove(i)
    End If
  Next
  Call DrsRequire(Not (frameB Is Nothing), "Run B's Frames/ShownRow is missing. Reconvert run B with the current drs-convert.")
  frameB.Name = DrsCompareGroup
  Call DrsRequire(frameB.Channels("ShownRow").Size = frameB.Channels("Time_s").Size, _
    "Run B's Frames/ShownRow is incomplete. Reconvert run B with the current drs-convert.")
  Call DrsCompareAlign(frameA, anchorA)
  Call DrsCompareAlign(frameB, anchorB)
  onA = DrsCompareOnA(frameB.Channels("Time_s"), anchorA, anchorB)

  Set area = sheet.Areas("Frame").SplitRight("Frame run B", 0.5)
  area.DisplayObjType = "Picture"
  Set area = sheet.Areas("Frame details").SplitRight("Frame details run B", 0.5)
  area.DisplayObjType = "TextBox"
  DrsCompareState = Array(DrsCompareGroup, runDirB, anchorA, anchorB, "" & label, onA)
  Call DrsCursorChanged(sheet.Cursor)
  Call View.Refresh()
End Sub

' Run B's capture folder, read from its header as DrsCheckRun read it.
Function DrsCompareRunDir(tdms)
  Dim access, store, props
  Set access = CreateDataFileHeaderAccess
  Set store = access.Open(tdms, "TDMS", True)
  Set props = store.RootElements(1).Properties
  props.ListInstanceProperties = True
  DrsCompareRunDir = "" & props("lba_run_dir").Value
End Function

Function DrsCompareHasChannel(group, name)
  Dim i
  DrsCompareHasChannel = False
  For i = 1 To group.Channels.Count
    If StrComp(group.Channels(i).Name, name, vbTextCompare) = 0 Then
      DrsCompareHasChannel = True
      Exit Function
    End If
  Next
End Function

' A new channel AlignedTime_s = Time_s - anchor, by ChnOffset's documented "free offset", then checked value by value.
Sub DrsCompareAlign(group, anchor)
  Dim times, aligned, i
  Set times = group.Channels("Time_s")
  Call DrsRequire(times.Size > 0, "A run has no frames to compare.")
  Call DrsRequire(Not DrsCompareHasChannel(group, "AlignedTime_s"), "A run already has AlignedTime_s. Reconvert it with the current drs-convert.")
  Set aligned = group.Channels.Add("AlignedTime_s", DataTypeChnFloat64)
  Call ChnOffset(times, aligned, -anchor, "free offset")
  Set aligned = group.Channels("AlignedTime_s")
  aligned.UnitSymbol = "s"
  Call DrsRequire(aligned.Size = times.Size, "DIAdem did not align every frame of a run.")
  For i = 1 To times.Size
    If aligned.Values(i) <> times.Values(i) - anchor Then
      Err.Raise vbObjectError + 1515, "DRS Compare", "DIAdem aligned a run's frame " & i & " away from Time_s minus its anchor."
    End If
  Next
End Sub

' An instant in whole nanoseconds, as src/compare.mjs nanoseconds: Int is the floor and keeps hours of nanoseconds,
' which overflow a Long (CLng), and Round would round halves to even.
Function DrsCompareNs(s)
  DrsCompareNs = Int(s * 1E9 + 0.5)
End Function

' Run B's frame instants on run A's time, rows 1 to Size, as src/compare.mjs onRunA: each frame's nanoseconds from run
' B's anchor, from run A's anchor, divided as the converter divides Time_s.
Function DrsCompareOnA(times, anchorA, anchorB)
  Dim onA(), i, shift
  ReDim onA(times.Size)
  shift = DrsCompareNs(anchorA) - DrsCompareNs(anchorB)
  For i = 1 To times.Size
    onA(i) = (DrsCompareNs(times.Values(i)) + shift) / 1E9
  Next
  DrsCompareOnA = onA
End Function

' A run's state from its packets at or before x: "before-first", "after-last" past its last packet, else "frame".
Function DrsCompareStateOf(row, packet, size, x, lastTime)
  DrsCompareStateOf = "frame"
  If row = 0 Then
    DrsCompareStateOf = "before-first"
  ElseIf packet = size Then
    If x > lastTime Then DrsCompareStateOf = "after-last"
  End If
End Function

' Run A at cursor x: the review's own lookup on Time_s, so its line and its picture show the same frame.
Sub DrsComparePlaceA(cols, x, ByRef state, ByRef row)
  Dim times, packet, nearest
  Set times = cols("Time_s")
  Call DrsFramePlace(times, cols("ShownRow"), x, packet, row, nearest)
  state = DrsCompareStateOf(row, packet, times.Size, x, times.Values(times.Size))
End Sub

' Run B at cursor x on run A's time, from its frames on run A's time (DrsCompareOnA), by DrsFramePlace's rule.
Sub DrsComparePlaceB(onA, shownRows, x, ByRef state, ByRef row)
  Dim lo, hi, mid, size, packet
  size = UBound(onA)
  lo = 1 : hi = size + 1
  Do While lo < hi
    mid = lo + (hi - lo) \ 2
    If onA(mid) <= x Then lo = mid + 1 Else hi = mid
  Loop
  packet = lo - 1
  row = 0
  If packet > 0 Then row = shownRows.Values(packet)
  state = DrsCompareStateOf(row, packet, size, x, onA(size))
End Sub

' One run's line in the comparison's caption.
Function DrsCompareLine(run, cols, state, row)
  If state = "before-first" Then
    DrsCompareLine = run & ": before its first frame"
  ElseIf state = "after-last" Then
    DrsCompareLine = run & ": after its last frame (frame " & cols("FrameIndex").Values(row) & " at aligned " & _
      cols("AlignedTime_s").Values(row) & " s)"
  Else
    DrsCompareLine = run & ": frame " & cols("FrameIndex").Values(row) & " at aligned " & cols("AlignedTime_s").Values(row) & " s"
  End If
End Function

' Called by DrsCursorChanged once run A's own frame is shown. Run B's picture shows only a frame in state "frame";
' run A's own area keeps the review's selection on Time_s, which marks a cursor past its end "(past end)".
Sub DrsCompareCursor(sheet, x)
  Dim groups, colsA, colsB, u, stateA, rowA, stateB, rowB, picture, caption, image, name, fso, text
  Set groups = Data.Root.ChannelGroups
  Set colsA = groups("Frames").Channels
  Set colsB = groups(DrsCompareState(0)).Channels
  u = x - DrsCompareState(2)
  Call DrsComparePlaceA(colsA, x, stateA, rowA)
  Call DrsComparePlaceB(DrsCompareState(5), colsB("ShownRow"), x, stateB, rowB)
  Set picture = sheet.Areas("Frame run B").DisplayObj
  Set caption = sheet.Areas("Frame details run B").DisplayObj
  image = ""
  If stateB = "frame" Then
    Set fso = DrsFso()
    name = DrsText(colsB("Image"), rowB, "")
    Call DrsRequire(fso.GetFileName(name) = name And InStr(name, ":") = 0 And LCase(Right(name, 4)) = ".png", "Invalid frame filename in run B; expected a PNG basename.")
    image = fso.BuildPath(DrsCompareState(1), name)
    If Not fso.FileExists(image) Then
      picture.FileName = ""
      caption.Text = "Run B's written frame PNG is missing. Restore run B's original capture folder."
      Err.Raise vbObjectError + 1515, "DRS Compare", "Run B's written frame PNG is missing. Restore run B's original capture folder."
    End If
  End If
  If picture.FileName <> image Then picture.FileName = image
  text = "Compared on " & DrsCompareState(4) & ": run A's at " & DrsCompareState(2) & " s, run B's at " & _
    DrsCompareState(3) & " s (offset " & (DrsCompareState(3) - DrsCompareState(2)) & " s)" & vbCrLf & _
    "Aligned cursor: " & u & " s" & vbCrLf & DrsCompareLine("Run A", colsA, stateA, rowA) & vbCrLf & _
    DrsCompareLine("Run B", colsB, stateB, rowB)
  caption.Text = text
  DrsCompareShown = Array(u, stateA, rowA, stateB, rowB)
End Sub
