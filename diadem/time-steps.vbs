Option Explicit
' E6 timing for the open DRS review (T-023, #77), apart from review.vbs so that each step is its own call into the
' review's user commands, as a context menu step is. Open the review and, before any step or cursor move, run it in
' SCRIPT:
'   Call ScriptStart("<this folder>\time-steps.vbs", "DrsTimeMenuSteps")

' One outcome's samples, in ms.
Class DrsTimeSamples
  Public Count
  Private items()
  Private Sub Class_Initialize()
    Count = 0
    ReDim items(15)
  End Sub
  Public Sub Add(sample)
    If Count > UBound(items) Then ReDim Preserve items(2 * Count)
    items(Count) = sample
    Count = Count + 1
  End Sub
  Public Function Stats()
    Stats = "n=" & Count & " " & DrsTimeStats(items, Count)
  End Function
End Class

' One step kind's timing: its first step, and every step by outcome. A move takes the cursor to another time; Pictures
' are the moves that showed another frame. A stationary step goes to a row tied with the cursor's time and a boundary
' step finds no row, so the cursor stays for both and neither is an E6 sample. Places is how many distinct times the
' kind can go to, and Ties how many more rows it has than places.
Class DrsTimeKind
  Public Name, Group, Label, Places, Ties, First, FirstOutcome, Eligible, Direction, Attempts, EndX, Timed
  Public Moves, Pictures, Stationary, Boundary
  Private Sub Class_Initialize()
    Set Moves = New DrsTimeSamples
    Set Pictures = New DrsTimeSamples
    Set Stationary = New DrsTimeSamples
    Set Boundary = New DrsTimeSamples
    Label = ""
    Places = 0
    Ties = 0
    Eligible = False
    Direction = "next"
    Attempts = 0
    Timed = False
  End Sub
End Class

' A DETT event type and VI, with how many events have them and whether those are at more than one time.
Class DrsTimePair
  Public EventType, Vi, Count, FirstTime, Distinct
End Class

' E6 (#77): times 100 cursor steps that move the cursor, as the context menu makes them, with the caption (E1) shown.
' Nothing is read or listed before the first sample, which is the review's first step after it opened: a frame step
' from where the open left the cursor. 20 steps of each event kind follow, each kind from the first written frame,
' stepping next and turning only where a step finds no row, and the frame steps fill the 100. A kind's first step
' includes making its list of matching rows, and is reported apart. A kind with fewer than two distinct times to go to
' has no E6 samples; 20 of its steps that find no row are timed instead. The DETT step looks for the rarest event type
' and VI at two or more times, and the VISA step for calls slower than the run's 95th percentile duration: reading the
' run for these is timed apart, and loads those channels before that kind's first step. Each sample runs from the
' step's start until VIEW has drawn what it changed (DIAdem stopwatch 49). The result, written to the DIAdem logfile and
' left in the global variable DrsTimeStepsReport, holds only times, counts and the filters' labels.
Sub DrsTimeMenuSteps()
  Dim sheet, cols, startX, firstX, kinds, groups, runs(4), overall, k, a, b, label, readMs, frameWant, report
  Dim callback, i, failure, description, refusal
  Set sheet = DrsActiveReview()
  refusal = "Timing starts with the review's first step. Open the review again and time it before any step or cursor move."
  Call DrsRequire(Not IsEmpty(DrsReviewOpenX), refusal)
  Call DrsRequire(DrsStepsMade = 0, refusal)
  Call DrsRequire(sheet.Cursor.X1 = DrsReviewOpenX, refusal)
  Call WndShow("VIEW", "SHOW")
  Call DrsRequire(View.AutoRefresh, "Timing needs VIEW's AutoRefresh on, so that each step redraws.")
  ' What the open left for VIEW to draw is drawn before the first sample starts.
  Call ProcessMessages()
  startX = sheet.Cursor.X1
  Set overall = New DrsTimeKind
  kinds = Array("frame", "marker", "gap", "dett", "visa")
  groups = Array("Frames", "Markers", "Frames", "DettEvents", "VisaCalls")
  For k = 0 To 4
    Set runs(k) = New DrsTimeKind
    runs(k).Name = kinds(k)
    runs(k).Group = groups(k)
  Next
  Call DrsTimeSegment(sheet, runs(0), overall, 20, Empty, Empty)
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  firstX = cols("Time_s").Values(DrsFirstWrittenRow(cols))
  For k = 1 To 4
    If Data.Root.ChannelGroups.Exists(groups(k)) Then
      a = Empty
      b = Empty
      label = ""
      Call StopWatchReset(49)
      If kinds(k) = "dett" Then Call DrsTimeDettFilter(Data.Root.ChannelGroups(groups(k)).Channels, a, b, label)
      If kinds(k) = "visa" Then Call DrsTimeVisaFilter(Data.Root.ChannelGroups(groups(k)).Channels, a, label)
      readMs = StopWatch(49) * 1000
      If Len(label) > 0 Then runs(k).Label = label & "; reading the run for it " & Round(readMs, 3) & " ms"
      If kinds(k) <> "visa" Or Not IsEmpty(a) Then
        Call DrsTimeStart(sheet, firstX)
        Call DrsTimeSegment(sheet, runs(k), overall, 20, a, b)
      End If
    End If
  Next
  ' The frame steps fill the 100 E6 samples, on from where they stopped.
  frameWant = 100 - overall.Moves.Count + runs(0).Moves.Count
  If frameWant > runs(0).Moves.Count Then
    Call DrsTimeStart(sheet, runs(0).EndX)
    Call DrsTimeSegment(sheet, runs(0), overall, frameWant, Empty, Empty)
  End If
  ' What the review's own work costs without a redraw: its cursor callback, 20 times at the last place.
  Set callback = New DrsTimeSamples
  View.AutoRefresh = False
  On Error Resume Next
  For i = 0 To 19
    Call StopWatchReset(49)
    Call DrsCursorChanged(sheet.Cursor)
    If Err.Number <> 0 Then Exit For
    Call callback.Add(StopWatch(49) * 1000)
  Next
  failure = Err.Number
  description = Err.Description
  On Error GoTo 0
  View.AutoRefresh = True
  Call DrsRequire(failure = 0, "The cursor callback failed; no timing verdict. " & description)
  sheet.Cursor.X1 = startX
  Call View.Refresh()
  report = "E6: first step after the review opened " & Round(runs(0).First, 3) & " ms, " & runs(0).FirstOutcome & _
    " | E6 moves " & overall.Moves.Stats() & "; new picture " & overall.Pictures.Stats() & "; stationary " & _
    overall.Stationary.Stats() & "; boundary " & overall.Boundary.Stats()
  For k = 0 To 4
    report = report & " | " & DrsTimeKindReport(runs(k))
  Next
  report = report & " | callback without redraw " & callback.Stats()
  Call LogFileWrite(report)
  If Not ItemInfoGet("DrsTimeStepsReport") Then Call GlobalDim("DrsTimeStepsReport")
  DrsTimeStepsReport = report
End Sub

' Puts the cursor at x before a kind's steps, untimed. VIEW draws the move and a whole refresh while the message queue
' is processed (DIAdem help, "Command: ProcessMessages"), before the next sample starts.
Sub DrsTimeStart(sheet, x)
  sheet.Cursor.X1 = x
  Call View.Refresh()
  Call ProcessMessages()
End Sub

' Steps a kind until it has want E6 samples or, with fewer than two places to go, want steps that found no row. Only a
' step that finds no row turns the direction. A step to a tied row does not move the cursor, so a kind with ties needs
' more steps for as many moves.
Sub DrsTimeSegment(sheet, run, overall, want, a, b)
  Dim limit, steps, outcome, sample, picture
  If run.Attempts = 0 Then
    limit = 2 * want + 4
  ElseIf run.Eligible Then
    limit = (want - run.Moves.Count) * (run.Ties + 2) + 4
  Else
    limit = (want - run.Boundary.Count + 1) * (run.Ties + 2) + 4
  End If
  steps = 0
  Do
    If run.Attempts > 0 Then
      If run.Eligible Then
        If run.Moves.Count >= want Then Exit Do
      ElseIf run.Boundary.Count >= want Then
        Exit Do
      End If
    End If
    steps = steps + 1
    Call DrsRequire(steps <= limit, "The " & run.Name & " steps did not finish within " & limit & " steps; no timing verdict.")
    outcome = DrsTimeStep(sheet, run.Name, run.Direction, a, b, sample, picture)
    run.Attempts = run.Attempts + 1
    If run.Attempts = 1 Then
      run.First = sample
      run.FirstOutcome = outcome
      Call DrsTimePlaces(run, a, b)
      run.Eligible = (run.Places >= 2)
      If run.Name = "frame" Then Call DrsRequire(run.Eligible, "Timing needs two distinct written frames.")
      If run.Eligible Then limit = want * (run.Ties + 2) + 4 Else limit = (want + 1) * (run.Ties + 2) + 4
      If outcome = "move" And Not run.Eligible Then run.FirstOutcome = "move, not an E6 sample"
    End If
    Select Case outcome
      Case "move"
        ' With fewer than two places, only the first step can move the cursor; FirstOutcome says so.
        If run.Eligible Then
          Call run.Moves.Add(sample)
          Call overall.Moves.Add(sample)
          If picture Then
            Call run.Pictures.Add(sample)
            Call overall.Pictures.Add(sample)
          End If
        End If
      Case "stationary"
        Call run.Stationary.Add(sample)
        Call overall.Stationary.Add(sample)
      Case "boundary"
        Call run.Boundary.Add(sample)
        Call overall.Boundary.Add(sample)
        If run.Direction = "next" Then run.Direction = "previous" Else run.Direction = "next"
    End Select
  Loop
  run.EndX = sheet.Cursor.X1
  run.Timed = True
End Sub

' One step, timed from its start until VIEW has drawn what it changed: "move" when the cursor went to another time,
' "stationary" when the step found a row tied with the cursor's time, and "boundary" when it found none. picture tells
' whether the caption now shows another frame.
Function DrsTimeStep(sheet, kind, direction, a, b, sample, picture)
  Dim x, shown, row, marker
  x = sheet.Cursor.X1
  shown = DrsShownRow
  sheet.Areas("Frame details").TagTemporary = "waiting"
  Call StopWatchReset(49)
  Select Case kind
    Case "frame"
      row = DrsStepFrame(direction)
    Case "marker"
      row = DrsStepMarker(direction)
    Case "gap"
      row = DrsStepGap(direction)
    Case "dett"
      row = DrsStepDett(direction, a, b)
    Case "visa"
      row = DrsStepVisa(direction, a)
  End Select
  ' VIEW draws a step's changes once control is back with DIAdem, as after a context menu step: here when the step's
  ' call into the review returns, or at the latest when the message queue is processed (DIAdem help, "Command:
  ' ProcessMessages"). A loop inside review.vbs timed only the review's own work: about 13 ms, against about 85 ms with
  ' VIEW's drawing on the laptop's real run (#77).
  Call ProcessMessages()
  sample = StopWatch(49) * 1000
  marker = sheet.Areas("Frame details").TagTemporary
  Call DrsRequire(IsNumeric(marker), "Cursor callback did not finish; no timing verdict.")
  Call DrsRequire(CDbl(marker) = sheet.Cursor.X1, "Cursor callback did not finish at the cursor; no timing verdict.")
  picture = (DrsShownRow <> shown)
  If row = 0 Then
    DrsTimeStep = "boundary"
  ElseIf sheet.Cursor.X1 = x Then
    DrsTimeStep = "stationary"
  Else
    DrsTimeStep = "move"
  End If
End Function

' After a kind's first step: how many distinct times it can go to, from the list that step made (E6), or for the frame
' steps none, one, or two and more written frames.
Sub DrsTimePlaces(run, a, b)
  Dim cols, first, list
  Set cols = Data.Root.ChannelGroups(run.Group).Channels
  run.Ties = 0
  run.Places = 0
  If run.Name = "frame" Then
    first = DrsFirstWrittenRow(cols)
    If first > 0 Then
      run.Places = 1
      If cols("NextWrittenRow").Values(first) > 0 Then run.Places = 2
    End If
  Else
    Set list = DrsStepListFor(DrsStepKeyOf(run.Name, a, b), run.Name, cols, cols("Time_s"), a, b)
    run.Places = list.Stops
    run.Ties = list.Count - list.Stops
  End If
End Sub

' M1: the DETT step's filter is the rarest event type and VI that the run has at two or more times, else the rarest. A
' VI DIAdem cannot read is left out. The label gives the type and how many events match, not the VI.
Sub DrsTimeDettFilter(events, a, b, label)
  Dim n, timeBlock, typeBlock, viBlock, pairs, row, t, e, v, key, pair, best
  n = events("Time_s").Size
  timeBlock = DrsBlock(events("Time_s"), n)
  typeBlock = DrsBlock(events("EventType"), n)
  viBlock = DrsBlock(events("VI"), n)
  Set pairs = CreateObject("Scripting.Dictionary")
  For row = 1 To n
    If IsArray(typeBlock) Then e = typeBlock(LBound(typeBlock) + row - 1) Else e = events("EventType").Values(row)
    If DrsIsValue(e) Then
      If IsArray(viBlock) Then v = "" & viBlock(LBound(viBlock) + row - 1) Else v = DrsText(events("VI"), row, Null)
      If Not IsNull(v) Then
        If IsArray(timeBlock) Then t = timeBlock(LBound(timeBlock) + row - 1) Else t = events("Time_s").Values(row)
        key = DrsKeyPart(e) & vbTab & v
        If pairs.Exists(key) Then
          Set pair = pairs(key)
          pair.Count = pair.Count + 1
          If t <> pair.FirstTime Then pair.Distinct = True
        Else
          Set pair = New DrsTimePair
          pair.EventType = e
          pair.Vi = v
          pair.Count = 1
          pair.FirstTime = t
          pair.Distinct = False
          pairs.Add key, pair
        End If
      End If
    End If
  Next
  Set best = Nothing
  For Each key In pairs.Keys
    Set pair = pairs(key)
    If best Is Nothing Then
      Set best = pair
    ElseIf pair.Distinct And Not best.Distinct Then
      Set best = pair
    ElseIf pair.Distinct = best.Distinct And pair.Count < best.Count Then
      Set best = pair
    End If
  Next
  a = Empty
  b = Empty
  If best Is Nothing Then
    label = "any event"
  Else
    a = best.EventType
    b = best.Vi
    label = "the rarest type and VI: type " & a & ", " & best.Count & " events"
  End If
End Sub

' M1: the VISA step's threshold is the run's 95th percentile duration, so it goes only to the slowest calls, as an
' operator's threshold would. Calls without a duration are left out; with none, a is Empty and VISA is not timed.
Sub DrsTimeVisaFilter(events, a, label)
  Dim n, block, values(), count, row, v, gap, i, j
  n = events("Duration_s").Size
  block = DrsBlock(events("Duration_s"), n)
  count = 0
  If n > 0 Then ReDim values(n - 1)
  For row = 1 To n
    If IsArray(block) Then v = block(LBound(block) + row - 1) Else v = events("Duration_s").Values(row)
    If DrsIsValue(v) Then
      values(count) = v
      count = count + 1
    End If
  Next
  a = Empty
  If count = 0 Then
    label = "no call has a duration, not timed"
    Exit Sub
  End If
  ' Shell sort: a run can hold many calls.
  gap = count \ 2
  Do While gap > 0
    For i = gap To count - 1
      v = values(i)
      j = i
      Do While j >= gap
        If values(j - gap) <= v Then Exit Do
        values(j) = values(j - gap)
        j = j - gap
      Loop
      values(j) = v
    Next
    gap = gap \ 2
  Loop
  a = values(Int(0.95 * (count - 1)))
  If a < 0 Then a = 0
  label = "slower than the 95th percentile, " & Round(a * 1000, 3) & " ms"
End Sub

Function DrsTimeKindReport(run)
  Dim text
  text = run.Name
  If Len(run.Label) > 0 Then text = text & " (" & run.Label & ")"
  If Not run.Timed Then
    If Len(run.Label) = 0 Then text = text & ": not in this run, not timed"
    DrsTimeKindReport = text
    Exit Function
  End If
  text = text & ": first step " & Round(run.First, 3) & " ms, " & run.FirstOutcome
  If run.Name <> "frame" Then text = text & "; places " & run.Places & ", tied rows " & run.Ties
  If Not run.Eligible Then text = text & "; fewer than two places, no E6 samples"
  DrsTimeKindReport = text & "; moves " & run.Moves.Stats() & "; new picture " & run.Pictures.Stats() & "; stationary " & _
    run.Stationary.Stats() & "; boundary " & run.Boundary.Stats()
End Function
