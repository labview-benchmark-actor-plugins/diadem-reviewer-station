Option Explicit
' E5 and P7 (ADR-0009 decision 3, ADR-0019): DIAdem REPORT pages of the open DRS review, saved as PDF under
' <stationRoot>\run-<uuid>\reports\. Registered with review.vbs (diadem/launch.vbs), so the context menu and a later
' native driver (E7) call the same functions:
'   DrsReportCursor()                    one page at the review cursor
'   DrsReportClip(fromRow, toRow)        one page per written frame between two rows of the Markers group
'   DrsReportClipByIds(fromId, toId)     the same, by marker Id
' Each returns Array(path, pages, elapsedMs). A refusal raises vbObjectError + 1516 with a description that starts
' with "[DRS-REPORT:<code>] ", and writes nothing. A report never overwrites a file, never writes inside the LBA run
' folder (DRS-REQ-014) and never writes the run.tdms or the captures: it only reads them.

' P7 refuses a clip of more pages than this (ADR-0019, decision 6): DIAdem builds and exports one page at a
' time while the review waits, so the limit bounds how long DIAdem is busy and how large the PDF grows.
Const DrsReportMaxPages = 200
' A page lists at most this many rows of each E1 kind, then says how many more there are.
Const DrsReportMaxRows = 8
' Text sizes are percent of the page height (DIAdem help, "Property: Size for Font"); a line takes 1.4 times its size in
' height. The page's lines are in Courier New (DIAdem help, "Property: Name for Font"), whose every character is 0.6 em
' wide; every UTF-16 code unit from U+1100 up (every East Asian wide or fullwidth block, each half of a surrogate pair)
' is counted as 1.2 em, a bound that also covers the font Windows falls back to, so a width is never under-estimated. An em is the text size, in percent of the page height,
' times the sheet's ratio of page height to page width (DrsReportPage) in percent of the page width. DrsReportMinFont,
' about 6 pt on a letter page, is the smallest size DRS writes: a page whose lines do not fit at that size is refused
' with report-too-dense (ADR-0019, decision 6).
Const DrsReportLineStep = 1.4
Const DrsReportFont = "Courier New"
Const DrsReportNarrowEm = 0.6
Const DrsReportWideEm = 1.2
Const DrsReportMinFont = 1
' What LBA writes into a run folder (CAPTURE_MARKERS and RUN_MARKERS in src/convert.mjs): a folder holding a capture
' marker is a run; NITraces marks a run only in a folder named run-<uuid>, so the trace inbox %USERPROFILE%\NITraces
' does not make the profile a run (#108). A NITraces folder itself, a run's traces or the inbox, is never written in.
Const DrsReportCaptureMarkers = "capture.json|ring.json|frames.jsonl|resources.jsonl|gpu.jsonl|gpu.json"
Const DrsReportNitraces = "NITraces"
Const DrsReportRunDirectory = "^run-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
' node -e: paths are UTF-16 hex arguments because WScript.Shell.Run expands %VAR% inside quoted arguments. Exit 3 when
' argv[2] is the canonical target of argv[1], or inside it. Components are resolved in filesystem order (including
' dangling link chains and `..` after a link); a missing non-link is harmless.
Const DrsReportInsideLink = "const f=require('fs'),p=require('path'),u=s=>{let r='';for(let i=0;i<s.length;i+=4)r+=String.fromCharCode(parseInt(s.slice(i,i+4),16));return r};const c=s=>{let a=p.isAbsolute(s)?s:p.resolve(s),h=p.parse(a).root,q=a.slice(h.length).split(/[\\/]+/).filter(Boolean),n=0;while(q.length){const z=q.shift();if(z==='.')continue;if(z==='..'){h=p.dirname(h);continue}const v=p.join(h,z);let l;try{h=f.realpathSync.native(v);continue}catch(e){if(e.code!=='ENOENT'&&e.code!=='ENOTDIR')throw e}try{l=f.lstatSync(v)}catch(e){if(e.code!=='ENOENT'&&e.code!=='ENOTDIR')throw e;h=v;continue}if(!l.isSymbolicLink()){h=v;continue}if(++n>40)throw Error('symbolic link cycle');const t=f.readlinkSync(v);if(p.isAbsolute(t)){h=p.parse(t).root;q=t.slice(h.length).split(/[\\/]+/).filter(Boolean).concat(q)}else q=t.split(/[\\/]+/).filter(Boolean).concat(q)}return h};const j=u(process.argv[1]),x=u(process.argv[2]);let l;try{l=f.lstatSync(j)}catch(e){if(e.code==='ENOENT'||e.code==='ENOTDIR')process.exit(0);throw e}if(!l.isSymbolicLink())process.exit(0);const g=c(j),r=p.relative(g.toLowerCase(),c(x).toLowerCase());process.exit(r===''||(r!=='..'&&!r.startsWith('..'+p.sep)&&!p.isAbsolute(r))?3:0)"
Const DrsReportSheet = "DRS Report"

Sub DrsReportRefuse(code, message)
  Err.Raise vbObjectError + 1516, "DRS Report", "[DRS-REPORT:" & code & "] " & message
End Sub

Sub DrsReportRequire(condition, code, message)
  If Not condition Then Call DrsReportRefuse(code, message)
End Sub

' E5: one page at the cursor's instant.
Function DrsReportCursor()
  Dim sheet, x, pages(0)
  Set sheet = DrsActiveReview()
  x = sheet.Cursor.X1
  Call DrsReportRequire(DrsIsValue(x), "no-cursor", "The review cursor has no position; nothing was saved.")
  pages(0) = Array(Empty, x)
  DrsReportCursor = DrsReportWrite("cursor-at-" & DrsReportInstantName(x), "Report at the cursor", pages)
End Function

' P7: rows of the Markers group, 1-based, as the context menu and the Data Portal show them.
Function DrsReportClip(fromRow, toRow)
  Dim markers, times, count, fromS, toS, frames, ftimes, written, first, last, row, pages, n, title
  Call DrsActiveReview()
  Set markers = Data.Root.ChannelGroups("Markers").Channels
  Set times = markers("Time_s")
  count = times.Size
  Call DrsReportRequireMarkers()
  Call DrsReportRequire(DrsReportIsRow(fromRow, count) And DrsReportIsRow(toRow, count), "marker-not-found", _
    "Give two markers as rows 1 to " & count & " of the Markers group; nothing was saved.")
  Call DrsReportRequire(fromRow <> toRow, "clip-same-marker", "Give two different markers; nothing was saved.")
  fromS = times.Values(fromRow)
  toS = times.Values(toRow)
  Call DrsReportRequire(DrsIsValue(fromS) And DrsIsValue(toS), "marker-not-found", "A chosen marker has no time; nothing was saved.")
  Call DrsReportRequire(fromS <= toS, "clip-order", "The first marker is after the second; give the earlier marker first. Nothing was saved.")
  ' The closed interval [from, to]: a frame written exactly at either marker is in the clip.
  Set frames = Data.Root.ChannelGroups("Frames").Channels
  Set ftimes = frames("Time_s")
  Set written = frames("Written")
  first = DrsUpperBound(ftimes, fromS, False) + 1
  last = DrsUpperBound(ftimes, toS, True)
  n = 0
  For row = first To last
    If written.Values(row) = 1 Then
      n = n + 1
      Call DrsReportRequire(n <= DrsReportMaxPages, "clip-too-long", "More than " & DrsReportMaxPages & " written frames are " & _
        "between these markers; a clip has at most " & DrsReportMaxPages & " pages. Choose markers closer together. Nothing was saved.")
    End If
  Next
  Call DrsReportRequire(n > 0, "empty-clip", "No written frame is between these markers (" & fromS & " s to " & toS & _
    " s, both included); nothing was saved.")
  ReDim pages(n - 1)
  n = 0
  For row = first To last
    If written.Values(row) = 1 Then
      pages(n) = Array(row, ftimes.Values(row))
      n = n + 1
    End If
  Next
  ' The title stays short enough for one line; the markers' kinds and labels go on the page's lines.
  title = "Clip from marker " & fromRow & " at " & fromS & " s to marker " & toRow & " at " & toS & " s" & vbLf & _
    "From: marker " & fromRow & ", " & DrsReportMarkerName(markers, fromRow) & vbLf & _
    "To: marker " & toRow & ", " & DrsReportMarkerName(markers, toRow)
  DrsReportClip = DrsReportWrite("clip-" & DrsReportInstantName(fromS) & "-to-" & DrsReportInstantName(toS), title, pages)
End Function

Function DrsReportClipByIds(fromId, toId)
  Call DrsActiveReview()
  Call DrsReportRequireMarkers()
  DrsReportClipByIds = DrsReportClip(DrsReportMarkerRow(fromId), DrsReportMarkerRow(toId))
End Function

Sub DrsReportRequireMarkers()
  Call DrsReportRequire(Data.Root.ChannelGroups("Markers").Channels("Time_s").Size > 0, "no-markers", _
    "This run has no markers, so there is no clip between two of them; nothing was saved.")
End Sub

' The Markers row of the one marker with this Id, as the agent stub's report.clip requires; an Id DIAdem cannot read
' never matches, and an empty Id is no marker's (an LBA marker written without an Id has an empty Id in run.tdms).
Function DrsReportMarkerRow(id)
  Dim ids, row, found, matches
  Call DrsReportRequire(VarType(id) = vbString, "marker-not-found", "Give the marker Id as text; nothing was saved.")
  Call DrsReportRequire(Len(id) > 0, "marker-not-found", "Give a marker Id that is not empty; nothing was saved.")
  Set ids = Data.Root.ChannelGroups("Markers").Channels("Id")
  matches = 0
  For row = 1 To ids.Size
    If DrsText(ids, row, Null) = id Then
      matches = matches + 1
      found = row
    End If
  Next
  Call DrsReportRequire(matches > 0, "marker-not-found", "No marker of this run has that Id; nothing was saved.")
  Call DrsReportRequire(matches = 1, "marker-not-found", matches & " markers of this run have that Id, so the Id is " & _
    "ambiguous: choose the marker by its row (#row in the menu) instead. Nothing was saved.")
  DrsReportMarkerRow = found
End Function

Function DrsReportIsRow(row, count)
  DrsReportIsRow = False
  If Not DrsIsValue(row) Then Exit Function
  If row <> Int(row) Then Exit Function
  DrsReportIsRow = (row >= 1 And row <= count)
End Function

Function DrsReportMarkerName(markers, row)
  DrsReportMarkerName = DrsText(markers("Kind"), row, "kind not readable in DIAdem") & " '" & _
    DrsText(markers("Label"), row, "label not readable in DIAdem") & "'"
End Function

' Whole microseconds with a sign, as text that needs no locale: +0.250000s.
Function DrsReportInstantName(x)
  Dim us, whole, part
  us = Round(Abs(x) * 1000000)
  whole = Fix(us / 1000000)
  part = us - whole * 1000000
  If x < 0 And us > 0 Then DrsReportInstantName = "-" Else DrsReportInstantName = "+"
  DrsReportInstantName = DrsReportInstantName & CStr(whole) & "." & Right("00000" & CStr(part), 6) & "s"
End Function

' Builds each page on a temporary REPORT sheet and appends it to a new PDF under the station's reports folder, then
' gives the PDF its name. pages holds Array(frameRow, instant); an Empty frameRow is the frame shown at the instant.
' The folder is checked again before each export, the publish and the removal of the partial file, as the converter
' checks its station root (T-014.1), and the partial file must still be this report's (DrsReportOwned) before each later export,
' the publish and the removal; the window between a check and the DIAdem or file call cannot be closed from VBScript.
Function DrsReportWrite(base, title, pages)
  Dim fso, folder, runFolder, target, partial, started, i, number, source, description, active, size, modified, owned, removed, wrote
  Set fso = DrsFso()
  folder = DrsReportFolder(fso, runFolder)
  Call DrsReportRequire(Not Report.Sheets.Exists(DrsReportSheet), "report-busy", "A REPORT sheet named " & DrsReportSheet & _
    " exists: another report is being made, or it was left behind. Remove it in REPORT and try again; nothing was saved.")
  target = DrsReportFreeName(fso, folder, base)
  ' Every page is appended, so the partial file must be new: its name is this report's own, and a free one, so a
  ' ~partial file left by a report that stopped is kept and never appended to.
  partial = DrsReportFreeName(fso, folder, "~partial-" & fso.GetBaseName(target) & "-" & DrsReportToken(fso))
  started = Timer
  active = Report.ActiveSheet.Name
  size = Empty
  wrote = False
  On Error Resume Next
  For i = 0 To UBound(pages)
    Call DrsReportPage(fso, title, i + 1, UBound(pages) + 1, pages(i)(0), pages(i)(1))
    If Err.Number <> 0 Then Exit For
    Call DrsReportRecheck(fso, folder, runFolder)
    If Err.Number <> 0 Then Exit For
    ' A folder that passes its check may still be another one: append only to the file this report wrote.
    If i > 0 Then Call DrsReportRequire(DrsReportOwned(fso, partial, size, modified), "report-target", "The unfinished report " & _
      partial & " changed or disappeared before page " & (i + 1) & "; nothing was saved.")
    If Err.Number <> 0 Then Exit For
    ' Always append: the partial file's name is new, and on the laptop's DIAdem 2026 an export with Append FALSE wrote
    ' no file, while TRUE made the file for the first page and appended the rest (FC-LAYOUT slice B1 native smoke).
    Call Report.Sheets(DrsReportSheet).ExportToPDF(partial, True)
    If Err.Number <> 0 Then Exit For
    wrote = True
    Call DrsReportRequire(fso.FileExists(partial), "report-failed", "DIAdem REPORT wrote no PDF for page " & (i + 1) & _
      "; nothing was saved.")
    If Err.Number <> 0 Then Exit For
    ' What this report wrote, so only that file is appended to, published or removed.
    size = fso.GetFile(partial).Size
    modified = fso.GetFile(partial).DateLastModified
    If Err.Number <> 0 Then Exit For
    Call Report.Sheets.Remove(DrsReportSheet)
    If Err.Number <> 0 Then Exit For
  Next
  number = Err.Number
  source = Err.Source
  description = Err.Description
  Err.Clear
  If Report.Sheets.Exists(DrsReportSheet) Then Call Report.Sheets.Remove(DrsReportSheet)
  If Report.Sheets.Exists(active) Then Call Report.Sheets(active).Activate()
  Err.Clear
  If number = 0 Then
    Call DrsReportRecheck(fso, folder, runFolder)
    If Err.Number <> 0 Then
      number = Err.Number
      description = Err.Description
    ElseIf Not DrsReportOwned(fso, partial, size, modified) Then
      number = vbObjectError + 1516
      description = "[DRS-REPORT:report-target] The unfinished report " & partial & _
        " changed or disappeared before publishing; nothing was saved."
    Else
      ' MoveFile refuses an existing target, so a report made meanwhile under the same name is kept.
      Call fso.MoveFile(partial, target)
      If Err.Number <> 0 Then
        number = vbObjectError + 1516
        description = "[DRS-REPORT:report-exists] " & target & " could not be written (" & DrsClause(Err.Description) & _
          "); an existing file is never replaced. Nothing was saved."
      End If
    End If
  ElseIf Left(description, 12) <> "[DRS-REPORT:" Then
    description = "[DRS-REPORT:report-failed] DIAdem REPORT could not make the report: " & DrsClause(description) & _
      ". Nothing was saved."
    number = vbObjectError + 1516
  End If
  Err.Clear
  removed = False
  If fso.FileExists(partial) Then
    ' Removed only while the folder still passes its check and the file is the one this report wrote.
    owned = False
    Call DrsReportRecheck(fso, folder, runFolder)
    If Err.Number = 0 Then owned = DrsReportOwned(fso, partial, size, modified)
    Err.Clear
    If owned Then
      Call fso.DeleteFile(partial)
      removed = (Err.Number = 0)
    End If
    Err.Clear
  End If
  ' A partial file this report wrote and did not remove, or one it would not remove, is named; it may have been moved
  ' away with its folder.
  If number <> 0 And Not removed And (fso.FileExists(partial) Or wrote) Then description = description & _
    " The unfinished report " & partial & " was left in place."
  Err.Clear
  On Error GoTo 0
  If number <> 0 Then Err.Raise number, "DRS Report", description
  DrsReportWrite = Array(target, UBound(pages) + 1, Round((DrsReportSeconds(started) * 1000), 0))
End Function

' Whether the partial file is still the one this report wrote: it exists with the size and last-written time recorded
' after this report's last export. This one test decides appending, publishing and removal.
Function DrsReportOwned(fso, partial, size, modified)
  DrsReportOwned = False
  If IsEmpty(size) Then Exit Function
  On Error Resume Next
  If fso.FileExists(partial) Then DrsReportOwned = (fso.GetFile(partial).Size = size And fso.GetFile(partial).DateLastModified = modified)
  If Err.Number <> 0 Then DrsReportOwned = False
  Err.Clear
End Function

' 12 hex digits for a partial file's name, from a random GUID (CoCreateGuid, through Scriptlet.TypeLib), else from two
' of FileSystemObject's random temporary names; neither is the clock.
Function DrsReportToken(fso)
  Dim guid
  On Error Resume Next
  guid = CreateObject("Scriptlet.TypeLib").GUID
  If Err.Number <> 0 Or Len(guid) < 37 Then
    guid = ""
    Err.Clear
  End If
  On Error GoTo 0
  If Len(guid) > 0 Then
    DrsReportToken = LCase(Mid(guid, 26, 12))
  Else
    DrsReportToken = LCase(Mid(fso.GetTempName(), 4, 5) & Mid(fso.GetTempName(), 4, 5))
  End If
End Function

' The check of DrsReportFolder again, on the same folder and LBA run folder, creating nothing.
Sub DrsReportRecheck(fso, folder, runFolder)
  Call DrsReportRequire(StrComp(fso.GetFileName(fso.GetParentFolderName(folder)), fso.GetFileName(runFolder), vbTextCompare) = 0, _
    "report-target", "The reports folder " & folder & " is not in the station's folder for its run. Nothing was saved.")
  Call DrsReportCheckTarget(fso, folder, runFolder)
End Sub

Function DrsReportSeconds(started)
  DrsReportSeconds = Timer - started
  If DrsReportSeconds < 0 Then DrsReportSeconds = DrsReportSeconds + 86400
End Function

' <stationRoot>\run-<uuid>\reports beside the review's run.tdms, created if missing (report-target if it cannot be), with the LBA run folder in runFolder; refused inside a captures\run-*
' folder, the LBA run folder, a NITraces folder or any folder that LBA owns as a run, and through a link or junction, as
' checkStationRoot in src/convert.mjs refuses a station root.
Function DrsReportFolder(fso, runFolder)
  Dim tdms, stationRunDir, cause
  tdms = DrsReviewRunTdms()
  Call DrsReportRequire(Not IsEmpty(tdms), "not-drs-review", "This review was not opened by DRS. Open the run with tools\open-review.ps1; nothing was saved.")
  stationRunDir = fso.GetParentFolderName(fso.GetAbsolutePathName(tdms))
  runFolder = fso.GetAbsolutePathName("" & Data.Root.Properties("lba_run_dir").Value)
  Call DrsReportRequire(StrComp(fso.GetFileName(stationRunDir), fso.GetFileName(runFolder), vbTextCompare) = 0, "report-target", _
    "This review's run.tdms is not in the station's folder for its run, so DRS has no reports folder for it. Open the run with " & _
    "tools\open-review.ps1; nothing was saved.")
  DrsReportFolder = fso.BuildPath(stationRunDir, "reports")
  Call DrsReportCheckTarget(fso, DrsReportFolder, runFolder)
  If Not fso.FolderExists(DrsReportFolder) Then
    On Error Resume Next
    Call fso.CreateFolder(DrsReportFolder)
    cause = Err.Description
    If Err.Number = 0 Then cause = Empty
    On Error GoTo 0
    Err.Clear
    If Not IsEmpty(cause) Then Call DrsReportRefuse("report-target", "The reports folder " & DrsReportFolder & _
      " could not be created (" & DrsClause(cause) & "). Nothing was saved.")
  End If
  Call DrsReportCheckTarget(fso, DrsReportFolder, runFolder)
End Function

Sub DrsReportCheckTarget(fso, path, runFolder)
  Dim parts, i, folder, name, why, markers, runName, longName, profile
  Set runName = New RegExp
  runName.Pattern = DrsReportRunDirectory
  runName.IgnoreCase = True
  parts = Split(path, "\")
  For i = 0 To UBound(parts) - 1
    If StrComp(parts(i), "captures", vbTextCompare) = 0 And LCase(Left(parts(i + 1), 4)) = "run-" Then
      Call DrsReportRefuse("report-target", "The reports folder " & path & " is inside a captures\run-* folder, where LBA " & _
        "keeps its runs; DRS never writes there. Nothing was saved.")
    End If
  Next
  If DrsReportWithin(fso, path, runFolder) Then Call DrsReportRefuse("report-target", "The reports folder " & path & _
    " is inside the LBA run folder; DRS never writes there (DRS-REQ-014). Nothing was saved.")
  folder = path
  Do While Len(folder) > 0
    If fso.FolderExists(folder) Then
      why = ""
      ' FILE_ATTRIBUTE_REPARSE_POINT: a link or junction could lead into a run folder.
      If (fso.GetFolder(folder).Attributes And 1024) <> 0 Then why = "is a link or junction"
      longName = DrsReportLongName(fso, folder)
      If Len(why) = 0 And IsEmpty(longName) Then why = "has a short (8.3) name whose long name DRS cannot read"
      If Len(why) = 0 And StrComp(longName, DrsReportNitraces, vbTextCompare) = 0 Then why = "is a " & _
        DrsReportNitraces & " folder, a run's traces or the trace inbox"
      If Len(why) = 0 And LCase(Left(longName, 4)) = "run-" And Len(fso.GetParentFolderName(folder)) > 0 Then
        If StrComp(DrsReportLongName(fso, fso.GetParentFolderName(folder)), "captures", vbTextCompare) = 0 Then why = _
          "is a captures\run-* folder, where LBA keeps its runs"
      End If
      markers = DrsReportCaptureMarkers
      If runName.Test(longName) Then markers = markers & "|" & DrsReportNitraces
      For Each name In Split(markers, "|")
        If Len(why) = 0 Then
          If fso.FileExists(fso.BuildPath(folder, name)) Or fso.FolderExists(fso.BuildPath(folder, name)) Then why = "holds " & name & ", so it is an LBA run folder"
        End If
      Next
      If Len(why) > 0 Then Call DrsReportRefuse("report-target", "DRS will not write the report under " & folder & ": it " & _
        why & " (DRS-REQ-014). Nothing was saved.")
      Call DrsReportCheckInboxLink(fso, path, fso.BuildPath(folder, DrsReportNitraces))
    End If
    folder = fso.GetParentFolderName(folder)
  Loop
  profile = CreateObject("WScript.Shell").Environment("Process")("USERPROFILE")
  If Len(profile) > 0 Then Call DrsReportCheckInboxLink(fso, path, fso.BuildPath(profile, DrsReportNitraces))
End Sub

' The folder's long name, or Empty when it cannot be read: a path may name a folder by its 8.3 short name, such as
' RUN-00~1, which no name rule matches. FileSystemObject keeps the name as given, so the shell resolves it.
Function DrsReportLongName(fso, folder)
  Dim item
  DrsReportLongName = fso.GetFileName(folder)
  If InStr(DrsReportLongName, "~") = 0 Then Exit Function
  DrsReportLongName = Empty
  On Error Resume Next
  Set item = CreateObject("Shell.Application").NameSpace(fso.GetAbsolutePathName(folder))
  If Err.Number = 0 Then
    If Not item Is Nothing Then
      If InStr(item.Self.Path, ":\") = 2 Or Left(item.Self.Path, 2) = "\\" Then DrsReportLongName = fso.GetFileName(item.Self.Path)
    End If
  End If
  On Error GoTo 0
  Err.Clear
End Function

' A NITraces entry that is a link or junction excludes its canonical target, as checkStationRoot in src/convert.mjs
' does (LBA ADR-0102): for the inbox in each folder above the report and for the capture account's inbox
' %USERPROFILE%\NITraces. FileSystemObject cannot read where a junction leads, so Node.js, which the station needs to
' open a review, resolves both paths: exit 0 outside the target, 3 inside it, anything else refused.
Sub DrsReportCheckInboxLink(fso, path, inbox)
  Dim code, cause
  cause = Empty
  On Error Resume Next
  code = DrsRunNode("""node"" -e """ & DrsReportInsideLink & """ " & DrsHex(inbox) & " " & DrsHex(path))
  If Err.Number <> 0 Then cause = "Node.js could not be started: " & DrsClause(Err.Description)
  On Error GoTo 0
  Err.Clear
  If IsEmpty(cause) And code = 3 Then cause = "it is inside the target of the trace inbox link " & inbox & _
    ", where LBA collects traces"
  If IsEmpty(cause) And code <> 0 Then cause = "DRS could not resolve where the trace inbox link " & inbox & _
    " leads (exit code " & code & ")"
  If Not IsEmpty(cause) Then Call DrsReportRefuse("report-target", "DRS will not write the report under " & path & ": " & _
    cause & " (DRS-REQ-014). Nothing was saved.")
End Sub

Function DrsReportWithin(fso, path, folder)
  DrsReportWithin = (Left(DrsReportKey(fso, path) & "\", Len(DrsReportKey(fso, folder)) + 1) = DrsReportKey(fso, folder) & "\")
End Function

' A path compared by the short (8.3) form of its nearest existing folder, so a long and a short name of one folder match.
Function DrsReportKey(fso, path)
  Dim head, tail
  head = fso.GetAbsolutePathName(path)
  tail = ""
  Do While Not fso.FolderExists(head)
    If Len(fso.GetParentFolderName(head)) = 0 Then Exit Do
    tail = "\" & fso.GetFileName(head) & tail
    head = fso.GetParentFolderName(head)
  Loop
  If fso.FolderExists(head) Then head = fso.GetFolder(head).ShortPath
  If Right(head, 1) = "\" Then head = Left(head, Len(head) - 1)
  DrsReportKey = LCase(head & tail)
End Function

' base.pdf, else base-2.pdf to base-99.pdf: the first name no file or folder has. An existing report is never replaced.
Function DrsReportFreeName(fso, folder, base)
  Dim i, name
  For i = 1 To 99
    If i = 1 Then name = base & ".pdf" Else name = base & "-" & i & ".pdf"
    name = fso.BuildPath(folder, name)
    If Not fso.FileExists(name) And Not fso.FolderExists(name) Then
      DrsReportFreeName = name
      Exit Function
    End If
  Next
  Call DrsReportRefuse("report-exists", base & ".pdf and " & base & "-2.pdf to " & base & "-99.pdf exist in " & folder & _
    "; DRS never replaces a report. Move some away and try again; nothing was saved.")
End Function

' One page: the title, the frame and its picture, every curve's value and the E1 trace at the instant. A missing picture,
' a curve without a value and an empty trace are stated on the page. Every line is on the page (DrsReportLayout), or
' the page is refused. The frame, its interval and its trace are the page's own frame row's, also for one of several
' frames written at the same instant.
Sub DrsReportPage(fso, title, page, pageCount, frameRow, x)
  Dim sheet, lines, frames, times, packet, row, picture, image, placed, i, heading, ratio
  Set frames = Data.Root.ChannelGroups("Frames").Channels
  Set times = frames("Time_s")
  row = frameRow
  If IsEmpty(row) Then
    packet = DrsUpperBound(times, x, True)
    row = 0
    If packet > 0 Then row = frames("ShownRow").Values(packet)
  End If
  lines = Array()
  heading = Split(title, vbLf, 2)
  If UBound(heading) > 0 Then Call DrsReportAdd(lines, heading(1))
  Call DrsReportAdd(lines, "Instant: " & x & " s" & " (page " & page & " of " & pageCount & ")")
  picture = DrsReportFrame(fso, frames, times, row, x, lines)
  Call DrsReportCurves(lines, x)
  Call DrsReportTrace(lines, frames, times, row)
  ' The sheet's own page format, landscape (DIAdem help, "Property: UseLocalSettings for SheetDimensions", "Property:
  ' Orientation for SheetDimensions"). The paper size stays the operator's global REPORT page format, which DRS does
  ' not change; its ratio of height to width is read from the sheet ("Property: Ratio for SheetDimensions") and sets
  ' how wide a character is.
  Set sheet = Report.Sheets.Add(DrsReportSheet)
  sheet.Dimensions.UseLocalSettings = True
  sheet.Dimensions.Orientation = ePageOrientationLandscape
  ratio = sheet.Dimensions.Ratio
  Call DrsReportRequire(DrsIsValue(ratio), "report-failed", "DIAdem REPORT gave no page format for the report; nothing was saved.")
  Call DrsReportRequire(ratio > 0, "report-failed", "DIAdem REPORT gave no page format for the report; nothing was saved.")
  placed = DrsReportLayout(lines, ratio)
  If IsEmpty(placed(1)) Then Call DrsReportRefuse("report-too-dense", "Page " & page & " has " & (UBound(lines) + 1) & _
    " lines (the frame, every curve's value and the trace at " & x & " s), more than fit on one page at the smallest " & _
    "text size DRS writes (" & DrsReportMinFont & " % of the page height). Nothing was saved.")
  Call DrsReportText(sheet, "Title", heading(0), 3, 96, 2.2, Empty)
  If Len(picture) > 0 Then
    Set image = sheet.Objects.Add(eReportObjectImage, "Frame")
    With image.Position.ByCoordinate
      .X1 = 3
      .X2 = 45
      .Y1 = 30
      .Y2 = 90
    End With
    image.FileName = picture
  End If
  For i = 0 To UBound(placed(1))
    Call DrsReportText(sheet, "Line " & (i + 1), placed(1)(i)(0), placed(1)(i)(1), placed(1)(i)(2), placed(0), DrsReportFont)
  Next
End Sub

' Where a page's lines go: Array(size, Array(Array(text, x, y), ...)), or Array(Empty, Empty) when they do not fit.
' The layouts are tried in order: the right half beside the picture, then also the space below the picture, at smaller
' sizes, then the right half in two columns. A line too long for its column goes on in the next lines, indented by four
' spaces; when no layout holds the wrapped lines, each line is cut to one with "..." at its end, so every line is
' still on the page.
Function DrsReportLayout(lines, ratio)
  Dim beside, below, half1, half2, layouts, clip, layout, placed
  beside = Array(48, 90, 3, 48)
  below = Array(3, 27, 3, 42)
  half1 = Array(48, 90, 3, 23.5)
  half2 = Array(72.5, 90, 3, 23.5)
  layouts = Array(Array(1.5, Array(beside)), Array(1.5, Array(beside, below)), Array(1.25, Array(beside, below)), _
    Array(DrsReportMinFont, Array(beside, below)), Array(DrsReportMinFont, Array(half1, half2, below)))
  For Each clip In Array(False, True)
    For Each layout In layouts
      placed = DrsReportFit(lines, layout(0), ratio, layout(1), clip)
      If Not IsEmpty(placed) Then
        DrsReportLayout = Array(layout(0), placed)
        Exit Function
      End If
    Next
  Next
  DrsReportLayout = Array(Empty, Empty)
End Function

' Columns are Array(x, top y, bottom y, width) in percent of the page; a line's lines stay in one column. A column
' holds width / (size * ratio) em of text.
Function DrsReportFit(lines, size, ratio, columns, clip)
  Dim placed, c, y, i, k, parts, ems, last, budget
  DrsReportFit = Empty
  placed = Array()
  c = 0
  y = columns(0)(1)
  For i = 0 To UBound(lines)
    Do
      ems = columns(c)(3) / (size * ratio)
      If clip Then
        parts = Array(DrsReportCut(lines(i), ems))
      Else
        ' The rows left in the column, with one to spare so rounding never refuses lines that fit: the check below
        ' still decides.
        budget = Int((y - columns(c)(2) + 0.0001) / (DrsReportLineStep * size)) + 2
        If budget < 1 Then budget = 1
        parts = DrsReportWrap(lines(i), ems, budget)
      End If
      If Not IsEmpty(parts) Then
        last = y - UBound(parts) * DrsReportLineStep * size
        If last >= columns(c)(2) - 0.0001 Then Exit Do
      End If
      c = c + 1
      If c > UBound(columns) Then Exit Function
      y = columns(c)(1)
    Loop
    For k = 0 To UBound(parts)
      ReDim Preserve placed(UBound(placed) + 1)
      placed(UBound(placed)) = Array(parts(k), columns(c)(0), y)
      y = y - DrsReportLineStep * size
    Next
  Next
  DrsReportFit = placed
End Function

' The width of one character in em. Every UTF-16 code unit from U+1100 up counts as wide: that holds every East Asian
' Wide and Fullwidth block of the BMP, both halves of a surrogate pair and characters Windows draws in a fallback font,
' so a width is never under-estimated; a few narrow characters above U+1100 (such as U+2026) are counted wide.
Function DrsReportEm(character)
  If (AscW(character) And &HFFFF&) >= &H1100& Then
    DrsReportEm = DrsReportWideEm
  Else
    DrsReportEm = DrsReportNarrowEm
  End If
End Function

' How many characters from the start of text fit in ems, never ending between the halves of a surrogate pair. It
' reads only as far as the first character that does not fit.
Function DrsReportFitChars(text, ems)
  Dim i, width, code
  width = 0
  For i = 1 To Len(text)
    width = width + DrsReportEm(Mid(text, i, 1))
    If width > ems + 0.000001 Then Exit For
  Next
  i = i - 1
  If i > 0 And i < Len(text) Then
    code = AscW(Mid(text, i, 1)) And &HFFFF&
    If code >= &HD800& And code <= &HDBFF& Then i = i - 1
  End If
  DrsReportFitChars = i
End Function

' A text's lines in a column of ems: each line breaks at its last space after its eighth character, else where the
' width runs out, and the next starts with four spaces. One pass from an offset: a line reads only as far as its width
' allows, so the work is bounded by the lines made, not by the text's length. Empty when it needs more than budget
' lines, which DrsReportFit takes as "does not fit in this column".
Function DrsReportWrap(text, ems, budget)
  Dim parts, count, n, p, indent, width, j, over, chars, code, cut, blank, part
  DrsReportWrap = Empty
  n = Len(text)
  p = 1
  indent = 0
  count = 0
  parts = Array()
  Do
    ' The line is indent spaces then text from p; j counts its characters read.
    width = 0
    over = False
    j = 0
    Do While j < indent + n - p + 1
      j = j + 1
      If j <= indent Then
        width = width + DrsReportNarrowEm
      Else
        width = width + DrsReportEm(Mid(text, p + j - indent - 1, 1))
      End If
      If width > ems + 0.000001 Then
        over = True
        Exit Do
      End If
    Loop
    If over Then
      chars = j - 1
      If chars > indent Then
        code = AscW(Mid(text, p + chars - indent - 1, 1)) And &HFFFF&
        If code >= &HD800& And code <= &HDBFF& Then chars = chars - 1
      End If
      cut = 0
      If chars + 1 > indent Then
        blank = InStrRev(Mid(text, p, chars + 1 - indent), " ")
        If blank > 0 Then cut = blank + indent
      End If
      If cut = 0 And indent > 0 Then
        cut = indent
        If chars + 1 < cut Then cut = chars + 1
      End If
      If cut <= 8 Then cut = chars + 1
      If cut - 1 > indent Then
        part = RTrim(Space(indent) & Mid(text, p, cut - 1 - indent))
        p = p + cut - 1 - indent
      Else
        part = ""
      End If
      Do While p <= n
        If Mid(text, p, 1) <> " " Then Exit Do
        p = p + 1
      Loop
      indent = 4
    Else
      part = Space(indent) & Mid(text, p)
    End If
    count = count + 1
    If count > budget Then Exit Function
    ReDim Preserve parts(count - 1)
    parts(count - 1) = part
  Loop While over
  DrsReportWrap = parts
End Function

Function DrsReportCut(text, ems)
  If DrsReportFitChars(text, ems) = Len(text) Then
    DrsReportCut = text
  Else
    DrsReportCut = RTrim(Left(text, DrsReportFitChars(text, ems - 3 * DrsReportNarrowEm))) & "..."
  End If
End Function

' A simple text: three @ show one @, so text from the run is never read as a DIAdem expression (DIAdem help, "Using the
' @ Character in DIAdem"). An Empty font keeps REPORT's default.
Sub DrsReportText(sheet, name, text, x, y, size, font)
  Dim item
  Set item = sheet.Objects.Add(eReportObjectText, name)
  item.Text = Replace(text, "@", "@@@")
  item.Font.Size = size
  If Not IsEmpty(font) Then item.Font.Name = font
  item.PositionXY.RelativePosition = eRelativePositionRightTop
  item.PositionXY.X = x
  item.PositionXY.Y = y
End Sub

Sub DrsReportAdd(lines, text)
  Dim line
  For Each line In Split(Replace(text, vbCr, ""), vbLf)
    ReDim Preserve lines(UBound(lines) + 1)
    lines(UBound(lines)) = line
  Next
End Sub

' The frame's lines; returns its picture's path, or "" with the reason on the page.
Function DrsReportFrame(fso, frames, times, row, x, lines)
  Dim name, path, arrival
  DrsReportFrame = ""
  If row = 0 Then
    Call DrsReportAdd(lines, "Frame: none. No written frame is at or before this instant, so there is no picture.")
    Exit Function
  End If
  arrival = frames("ArrivalTimed").Values(row)
  If arrival = 1 Then
    arrival = "yes"
  ElseIf arrival = 0 Then
    arrival = "no"
  Else
    arrival = "unknown"
  End If
  Call DrsReportAdd(lines, "Frame " & frames("FrameIndex").Values(row) & " at " & times.Values(row) & " s; " & _
    Round((x - times.Values(row)) * 1000, 3) & " ms before the instant; arrival-timed: " & arrival)
  name = DrsText(frames("Image"), row, "")
  If fso.GetFileName(name) <> name Or InStr(name, ":") > 0 Or LCase(Right(name, 4)) <> ".png" Then
    Call DrsReportAdd(lines, "Picture: not shown. The frame's file name is not a PNG name in the capture folder.")
    Exit Function
  End If
  path = fso.BuildPath(Data.Root.Properties("lba_run_dir").Value, name)
  If Not fso.FileExists(path) Then
    Call DrsReportAdd(lines, "Picture: missing. " & name & " is not in the original capture folder.")
    Exit Function
  End If
  Call DrsReportAdd(lines, "Picture: " & name)
  DrsReportFrame = path
End Function

' Every resource and GPU curve (CURVE_CHANNELS in src/uniform.mjs): its last sample at or before the instant, or why
' it has none there.
Sub DrsReportCurves(lines, x)
  Dim groupName, pattern, group, times, at, channel, value, unit, n, i, why
  Call DrsReportAdd(lines, "Curves at this instant:")
  n = 0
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
          n = n + 1
          unit = "" & channel.UnitSymbol
          If Len(unit) > 0 Then unit = " " & unit
          value = DrsCurveAt(times, at, channel, x, why)
          If Len(why) > 0 Then
            value = "not sampled (" & why & ")"
          Else
            value = Round(value, 6) & unit & " (sample at " & times.Values(at) & " s)"
          End If
          Call DrsReportAdd(lines, "  " & groupName & "/" & channel.Name & ": " & value)
        End If
      Next
    End If
  Next
  If n = 0 Then Call DrsReportAdd(lines, "  none: this run has no resource or GPU curves.")
End Sub

' E1 at the frame shown at the instant: the review caption's trace text, then the window's DETT events, VISA calls and
' markers, each up to DrsReportMaxRows rows.
Sub DrsReportTrace(lines, frames, times, shown)
  Dim absent
  Call DrsReportAdd(lines, Mid(DrsTraceText(frames, times, shown), Len(vbCrLf) + 1))
  If shown = 0 Then Exit Sub
  absent = ", " & DrsRootText("absent_inputs") & ","
  If DrsHasDettTrace() Then Call DrsReportRows(lines, "DETT events", "DettEvents", frames("DettCount").Values(shown), frames("FirstDettRow").Values(shown))
  If InStr(absent, ", iotrace-export,") = 0 Then Call DrsReportRows(lines, "I/O Trace calls", "VisaCalls", frames("VisaCount").Values(shown), frames("FirstVisaRow").Values(shown))
  Call DrsReportRows(lines, "Markers", "Markers", frames("MarkerCount").Values(shown), frames("FirstMarkerRow").Values(shown))
End Sub

Sub DrsReportRows(lines, what, groupName, count, first)
  Dim cols, i, row, text, duration
  If count < 1 Then
    Call DrsReportAdd(lines, what & " in this window: none.")
    Exit Sub
  End If
  Call DrsReportAdd(lines, what & " in this window:")
  Set cols = Data.Root.ChannelGroups(groupName).Channels
  For i = 0 To count - 1
    If i = DrsReportMaxRows Then
      Call DrsReportAdd(lines, "  ... " & (count - i) & " more not listed.")
      Exit Sub
    End If
    row = first + i
    text = "  " & cols("Time_s").Values(row) & " s: "
    Select Case groupName
      Case "DettEvents"
        text = text & "type " & cols("EventType").Values(row) & ", " & DrsText(cols("VI"), row, "(VI not readable in DIAdem)") & _
          ", " & DrsText(cols("Event"), row, "(event not readable in DIAdem)")
      Case "VisaCalls"
        duration = cols("Duration_s").Values(row)
        If DrsIsValue(duration) Then duration = Round(duration * 1000, 3) & " ms" Else duration = "no duration"
        text = text & DrsText(cols("Call"), row, "(call not readable in DIAdem)") & ", " & duration & ", status " & _
          DrsText(cols("StatusCode"), row, "(not readable in DIAdem)")
      Case Else
        text = text & DrsReportMarkerName(cols, row)
    End Select
    Call DrsReportAdd(lines, text)
  Next
End Sub

' The context menu's commands: a saved report's path, or why there is none.
Sub DrsReportCursorCommand()
  Dim result
  result = DrsReportCursor()
  Call MsgBoxDisp("Report saved: " & result(0) & " (" & result(1) & " page).", "MB_OK", "MsgTypeNote")
End Sub

Sub DrsReportClipCommand(sheet)
  Dim answer, markers, times, x, fromRow, toRow, result
  Set markers = Data.Root.ChannelGroups("Markers").Channels
  Set times = markers("Time_s")
  Call DrsReportRequireMarkers()
  ' The last marker at or before the cursor and the one after it.
  x = sheet.Cursor.X1
  fromRow = DrsUpperBound(times, x, True)
  If fromRow = 0 Then fromRow = 1
  toRow = fromRow + 1
  If toRow > times.Size Then toRow = times.Size
  answer = InputBoxDisp(Array("From marker: #row (1 to " & times.Size & ") or its Id", _
    "To marker: #row or its Id (frames at either marker are included)"), "DRS Review: report a clip between two markers", _
    Array("#" & fromRow, "#" & toRow))
  If IsNull(answer) Then Exit Sub
  result = DrsReportClip(DrsReportMarkerInput(answer(0)), DrsReportMarkerInput(answer(1)))
  Call MsgBoxDisp("Report saved: " & result(0) & " (" & result(1) & " pages).", "MB_OK", "MsgTypeNote")
End Sub

' "#" and digits, nothing else, is a row of the Markers group; any other text is a marker Id, so an Id that looks like a
' number is still an Id, and a marker whose Id starts with # is chosen by its row.
Function DrsReportMarkerInput(text)
  Dim pattern
  Set pattern = New RegExp
  pattern.Pattern = "^#[0-9]+$"
  If Not pattern.Test(text) Then
    DrsReportMarkerInput = DrsReportMarkerRow("" & text)
  ElseIf Len(text) > 16 Then
    DrsReportMarkerInput = 0
  Else
    DrsReportMarkerInput = CDbl(Mid(text, 2))
  End If
End Function
