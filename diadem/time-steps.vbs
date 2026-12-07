Option Explicit
' E6 timing for the open DRS review (T-023, #77), apart from review.vbs so that each step is its own call into the
' review's user commands, as a context menu step is. With the review open, run it in SCRIPT:
'   Call ScriptStart("<this folder>\time-steps.vbs", "DrsTimeMenuSteps")

' E6 (#77): times 100 steps that move the cursor, as the context menu makes them, with the caption (E1) shown: 20 of each
' step kind that has at least two places to go, the rest by written frame. Each kind starts at the first written frame
' and steps next, turning at the end; a step that finds nothing there is timed apart. The lists of matching rows are made
' again first, so a kind's first step includes making its list. Each sample runs from the step's start until VIEW has
' drawn what it changed: the cursor, picture and caption (DIAdem stopwatch 49). The result, written to the DIAdem logfile
' and left in the global variable DrsTimeStepsReport, holds only times and counts.
Sub DrsTimeMenuSteps()
  Dim sheet, cols, first, startX, firstX, kinds, groups, counts(4), a, b, k, available, want, done, i, row, direction
  Dim samples(99), kindSamples(99), kindCount, boundary(), boundaryCount, sample, attempts, report, marker, x, events
  Dim failure, description
  Set sheet = DrsActiveReview()
  Call WndShow("VIEW", "SHOW")
  Call DrsRequire(View.AutoRefresh, "Timing needs VIEW's AutoRefresh on, so that each step redraws.")
  Set cols = Data.Root.ChannelGroups("Frames").Channels
  first = DrsFirstWrittenRow(cols)
  Call DrsRequire(first > 0, "Timing needs two distinct written frames.")
  Call DrsRequire(cols("NextWrittenRow").Values(first) > 0, "Timing needs two distinct written frames.")
  startX = sheet.Cursor.X1
  firstX = cols("Time_s").Values(first)
  kinds = Array("frame", "marker", "gap", "dett", "visa")
  groups = Array("Frames", "Markers", "Frames", "DettEvents", "VisaCalls")
  ' The DETT step looks for the type and VI of the run's first DETT event, or only its type if DIAdem cannot read the VI.
  If Data.Root.ChannelGroups.Exists("DettEvents") Then
    Set events = Data.Root.ChannelGroups("DettEvents").Channels
    If events("Time_s").Size > 0 Then
      a = events("EventType").Values(1)
      b = DrsText(events("VI"), 1, Null)
      If IsNull(b) Then b = Empty
      If Not DrsIsValue(a) Then a = Empty
    End If
  End If
  counts(0) = 2
  available = 1
  For k = 1 To 4
    counts(k) = 0
    If Data.Root.ChannelGroups.Exists(groups(k)) Then
      Set events = Data.Root.ChannelGroups(groups(k)).Channels
      Select Case kinds(k)
        Case "dett"
          counts(k) = DrsStepList("dett" & vbTab & DrsKeyPart(a) & vbTab & DrsKeyPart(b), "dett", events, events("Time_s"), a, b)(4)
        Case "visa"
          counts(k) = DrsStepList("visa" & vbTab & DrsKeyPart(0) & vbTab & DrsKeyPart(Empty), "visa", events, events("Time_s"), 0, Empty)(4)
        Case Else
          counts(k) = DrsStepList(kinds(k) & vbTab & DrsKeyPart(Empty) & vbTab & DrsKeyPart(Empty), kinds(k), events, events("Time_s"), Empty, Empty)(4)
      End Select
    End If
    If counts(k) >= 2 Then available = available + 1
  Next
  DrsStepLists = Empty
  DrsStepKey = Empty
  DrsStepX = Empty
  ReDim boundary(0)
  boundaryCount = 0
  done = 0
  report = ""
  For k = 0 To 4
    If counts(k) >= 2 Then
      want = 100 \ available
      If k = 0 Then want = want + 100 Mod available
      sheet.Cursor.X1 = firstX
      Call View.Refresh()
      direction = "next"
      kindCount = 0
      attempts = 0
      Do While kindCount < want
        attempts = attempts + 1
        Call DrsRequire(attempts <= 2 * want + 4, "A step kind did not move the cursor; no timing verdict.")
        sheet.Areas("Frame details").TagTemporary = "waiting"
        Call StopWatchReset(49)
        Select Case kinds(k)
          Case "frame"
            row = DrsStepFrame(direction)
          Case "marker"
            row = DrsStepMarker(direction)
          Case "gap"
            row = DrsStepGap(direction)
          Case "dett"
            row = DrsStepDett(direction, a, b)
          Case "visa"
            row = DrsStepVisa(direction, 0)
        End Select
        ' VIEW draws a step's changes once control is back with DIAdem, as after a context menu step: here when the step's
        ' call into the review returns, or at the latest when the message queue is processed (DIAdem help, "Command:
        ' ProcessMessages"). A loop inside review.vbs timed only the review's own work: about 13 ms, against about 85 ms
        ' with VIEW's drawing on the laptop's real run (#77).
        Call ProcessMessages()
        sample = StopWatch(49) * 1000
        marker = sheet.Areas("Frame details").TagTemporary
        Call DrsRequire(IsNumeric(marker), "Cursor callback did not finish; no timing verdict.")
        x = sheet.Cursor.X1
        Call DrsRequire(CDbl(marker) = x, "Cursor callback did not finish at the cursor; no timing verdict.")
        If row = 0 Then
          ReDim Preserve boundary(boundaryCount)
          boundary(boundaryCount) = sample
          boundaryCount = boundaryCount + 1
          If direction = "next" Then direction = "previous" Else direction = "next"
        Else
          kindSamples(kindCount) = sample
          kindCount = kindCount + 1
          samples(done) = sample
          done = done + 1
        End If
      Loop
      report = report & "; " & kinds(k) & " n=" & kindCount & " " & DrsTimeStats(kindSamples, kindCount)
    Else
      report = report & "; " & kinds(k) & " not exercised (fewer than two places)"
    End If
  Next
  ' What the review's own work costs without a redraw: its cursor callback, 20 times at the last place.
  View.AutoRefresh = False
  On Error Resume Next
  For i = 0 To 19
    Call StopWatchReset(49)
    Call DrsCursorChanged(sheet.Cursor)
    If Err.Number <> 0 Then Exit For
    kindSamples(i) = StopWatch(49) * 1000
  Next
  failure = Err.Number
  description = Err.Description
  On Error GoTo 0
  View.AutoRefresh = True
  Call DrsRequire(failure = 0, "The cursor callback failed; no timing verdict. " & description)
  sheet.Cursor.X1 = startX
  Call View.Refresh()
  report = "E6: " & done & " cursor steps with E1 shown; " & DrsTimeStats(samples, done) & "; boundary steps " & boundaryCount & _
    " " & DrsTimeStats(boundary, boundaryCount) & report & "; callback without redraw n=20 " & DrsTimeStats(kindSamples, 20)
  Call LogFileWrite(report)
  If Not ItemInfoGet("DrsTimeStepsReport") Then Call GlobalDim("DrsTimeStepsReport")
  DrsTimeStepsReport = report
End Sub
