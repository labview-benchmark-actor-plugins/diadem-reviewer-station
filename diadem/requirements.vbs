Option Explicit

Sub DrsRequirementsRequire(condition, message)
  If Not condition Then Err.Raise vbObjectError + 1521, "DRS Ecosystem Review", message
End Sub

Function DrsRequirementsSessionRefusal(message)
  DrsRequirementsSessionRefusal = "[DRS-SESSION] " & message
End Function

Sub DrsOpenRequirements(tdms)
  Dim groups, group, props, rootValues, groupCount, showingCallbacks, selectedCallbacks, i, key, number, source, description, rollback
  Set groups = Data.Root.ChannelGroups
  Call DrsRequirementsRequire(Not View.Sheets.Exists("DRS Ecosystem Review"), _
    DrsRequirementsSessionRefusal("DRS Ecosystem Review already exists. Use its sheet or start a separate review session."))
  For i = 1 To groups.Count
    Set group = groups(i)
    Call DrsRequirementsRequire(group.Channels.Count = 0, _
      DrsRequirementsSessionRefusal("Data Portal is not empty. Use an empty review session; DRS will not clear your data."))
    Call DrsRequirementsRequire(StrComp(group.Name, "DRS Requirements Summary", vbTextCompare) <> 0, _
      DrsRequirementsSessionRefusal("Data Portal already contains a DRS requirements group. Use an empty review session."))
  Next
  Call DrsRequirementsCheck(tdms)
  groupCount = groups.Count
  Set props = Data.Root.Properties
  Set rootValues = CreateObject("Scripting.Dictionary")
  rootValues.CompareMode = vbTextCompare
  For i = 1 To props.Count
    rootValues(props(i).Name) = props(i).Value
  Next
  showingCallbacks = View.Events.OnShowingContextMenu
  selectedCallbacks = View.Events.OnContextMenuPointSelected
  On Error Resume Next
  Call DrsRequirementsBuild(tdms)
  If Err.Number = 0 Then Exit Sub
  number = Err.Number
  source = Err.Source
  description = Err.Description
  On Error GoTo 0
  rollback = DrsRequirementsUndo(groupCount, rootValues, showingCallbacks, selectedCallbacks)
  If Len(rollback) > 0 Then description = description & " Rollback incomplete: " & rollback
  Err.Raise number, source, description
End Sub

Sub DrsRequirementsCheck(tdms)
  Dim access, store, props, schema
  Set access = CreateDataFileHeaderAccess
  Set store = access.Open(tdms, "TDMS", True)
  Set props = store.RootElements(1).Properties
  props.ListInstanceProperties = True
  Call DrsRequirementsRequire(props.Exists("schema"), "Not an ecosystem requirements snapshot. Use open-requirements.ps1.")
  schema = props("schema").Value
  Set props = Nothing
  Set store = Nothing
  Call DrsRequirementsRequire(schema = "ecosystem-requirements@1", "Unsupported ecosystem requirements snapshot schema.")
End Sub

Sub DrsRequirementsRecordRollbackError(ByRef failures, number, description)
  If number <> 0 Then failures = failures & " [" & number & "] " & description
  Err.Clear
End Sub

Function DrsRequirementsUndo(groupCount, rootValues, showingCallbacks, selectedCallbacks)
  Dim groups, props, i, key, value, original, failures
  failures = ""
  On Error Resume Next
  If View.Events.OnContextMenuPointSelected <> selectedCallbacks Then View.Events.OnContextMenuPointSelected = selectedCallbacks
  Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
  If View.Events.OnShowingContextMenu <> showingCallbacks Then View.Events.OnShowingContextMenu = showingCallbacks
  Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
  If View.Sheets.Exists("DRS Ecosystem Review") Then Call View.Sheets.Remove("DRS Ecosystem Review")
  Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
  Set groups = Data.Root.ChannelGroups
  For i = groups.Count To groupCount + 1 Step -1
    Call groups.Remove(i)
    Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  Set props = Data.Root.Properties
  For i = props.Count To 1 Step -1
    If Not rootValues.Exists(props(i).Name) Then Call props.Remove(i)
    Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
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
    Call DrsRequirementsRecordRollbackError(failures, Err.Number, Err.Description)
  Next
  DrsRequirementsUndo = Trim(failures)
End Function

Function DrsRequirementsNewChannel(group, name, dataType)
  Set DrsRequirementsNewChannel = group.Channels.Add(name, dataType)
End Function

Sub DrsRequirementsBuild(tdms)
  Dim groups, group, summary, sheet, summaryArea, detailArea, headerArea, table
  Dim repository, level, label, reason, distribution, conclusion, normalized, i, row, countVerified, countPartial
  Dim countSpecified, countOther, channel, detail
  Call DataFileLoad(tdms, "TDMS", "Load")
  Set groups = Data.Root.ChannelGroups
  Set summary = groups.Add("DRS Requirements Summary")

  Call DrsRequirementsNewChannel(summary, "Repository", DataTypeChnString)
  Call DrsRequirementsNewChannel(summary, "Verified", DataTypeChnFloat64)
  Call DrsRequirementsNewChannel(summary, "Partial", DataTypeChnFloat64)
  Call DrsRequirementsNewChannel(summary, "Specified", DataTypeChnFloat64)
  Call DrsRequirementsNewChannel(summary, "Other", DataTypeChnFloat64)
  Call DrsRequirementsNewChannel(summary, "Level", DataTypeChnString)
  Call DrsRequirementsNewChannel(summary, "Label", DataTypeChnString)
  Call DrsRequirementsNewChannel(summary, "Distribution", DataTypeChnString)
  Call DrsRequirementsNewChannel(summary, "UnknownReason", DataTypeChnString)
  Call DrsRequirementsNewChannel(summary, "ALWConclusion", DataTypeChnString)

  row = 0
  For Each group In groups
    If group.Properties.Exists("repository") Then
      row = row + 1
      repository = CStr(group.Properties("repository").Value)
      level = CStr(group.Properties("level").Value)
      label = CStr(group.Properties("label").Value)
      reason = CStr(group.Properties("level_reason").Value)
      conclusion = CStr(group.Properties("alw_conclusion").Value)
      If level <> "L4" Then label = "heuristic"
      countVerified = 0 : countPartial = 0 : countSpecified = 0 : countOther = 0
      Set normalized = group.Channels("Normalized")
      For i = 1 To normalized.Size
        Select Case CStr(normalized.Values(i))
          Case "verified": countVerified = countVerified + 1
          Case "partial": countPartial = countPartial + 1
          Case "specified": countSpecified = countSpecified + 1
          Case Else: countOther = countOther + 1
        End Select
      Next
      distribution = "L0=" & group.Properties("count_L0").Value & _
        "; L1=" & group.Properties("count_L1").Value & _
        "; L2=" & group.Properties("count_L2").Value & _
        "; L3=" & group.Properties("count_L3").Value & _
        "; L4=" & group.Properties("count_L4").Value
      If level <> "UNKNOWN" Then reason = ""
      summary.Channels("Repository").Values(row) = repository
      summary.Channels("Verified").Values(row) = countVerified
      summary.Channels("Partial").Values(row) = countPartial
      summary.Channels("Specified").Values(row) = countSpecified
      summary.Channels("Other").Values(row) = countOther
      summary.Channels("Level").Values(row) = level
      summary.Channels("Label").Values(row) = label
      summary.Channels("Distribution").Values(row) = distribution
      summary.Channels("UnknownReason").Values(row) = reason
      summary.Channels("ALWConclusion").Values(row) = conclusion
    End If
  Next
  Call DrsRequirementsRequire(row > 0, "The converted snapshot contains no repository groups.")

  Set sheet = View.Sheets.Add("DRS Ecosystem Review")
  Set headerArea = sheet.ActiveArea
  Set detailArea = headerArea.SplitBottom("Selected repository", 0.48)
  Set summaryArea = headerArea.SplitBottom("Repositories", 0.81)
  headerArea.DisplayObjType = "TextBox"
  headerArea.DisplayObj.Text = "Scope: " & Data.Root.Properties("scope").Value & _
    "    Built: " & Data.Root.Properties("built_at").Value & vbCrLf & _
    "Select a repository cell, then choose Show details for that repository from its context menu."

  summaryArea.DisplayObjType = "ChannelTable"
  Set table = summaryArea.DisplayObj
  table.DynamicMode = "None"
  For Each channel In Array("Repository", "Verified", "Partial", "Specified", "Other", _
                            "Level", "Label", "Distribution", "UnknownReason", "ALWConclusion")
    Call table.Columns.Add("DRS Requirements Summary/" & channel)
  Next
  detailArea.DisplayObjType = "TextBox"
  sheet.TagTemporary = "drs-requirements/snapshot@1"
  Call sheet.Activate()
  summaryArea.Active = True
  Call table.SetActiveCell(1, 1)
  Call DrsRequirementsShow(sheet, CStr(summary.Channels("Repository").Values(1)))
  Call DrsRequirementsRegisterMenu()
  Call WndShow("VIEW", "SHOW")
  Call View.Refresh()
End Sub

Sub DrsRequirementsRegisterMenu()
  If Not DrsRequirementsHasUserCommand(View.Events.OnShowingContextMenu, "DrsRequirementsMenuShowing") Then
    Call AddUserCommandToEvent("View.Events.OnShowingContextMenu", "DrsRequirementsMenuShowing")
  End If
  If Not DrsRequirementsHasUserCommand(View.Events.OnContextMenuPointSelected, "DrsRequirementsMenuSelected") Then
    Call AddUserCommandToEvent("View.Events.OnContextMenuPointSelected", "DrsRequirementsMenuSelected")
  End If
End Sub

Function DrsRequirementsFindGroup(repository)
  Dim group, i
  For i = 1 To Data.Root.ChannelGroups.Count
    Set group = Data.Root.ChannelGroups(i)
    If group.Properties.Exists("repository") Then
      If StrComp(CStr(group.Properties("repository").Value), repository, vbBinaryCompare) = 0 Then
        Set DrsRequirementsFindGroup = group
        Exit Function
      End If
    End If
  Next
  Set DrsRequirementsFindGroup = Nothing
End Function

Sub DrsRequirementsShow(sheet, repository)
  Dim group, requirements, api, text, i, level, label
  Set group = DrsRequirementsFindGroup(repository)
  Call DrsRequirementsRequire(Not (group Is Nothing), "The selected repository is missing from the converted snapshot.")
  Set requirements = group.Channels("ReqID")
  Set api = group.Channels("ApiID")
  text = "Repository: " & repository & vbCrLf & vbCrLf & "Requirements" & vbCrLf
  For i = 1 To requirements.Size
    text = text & group.Channels("ReqID").Values(i) & " | " & _
      group.Channels("Status").Values(i) & " | " & group.Channels("Normalized").Values(i) & _
      " | tests: " & group.Channels("TestIDs").Values(i) & vbCrLf
  Next
  text = text & vbCrLf & "API elements" & vbCrLf
  For i = 1 To api.Size
    level = CStr(group.Channels("Level").Values(i))
    label = CStr(group.Channels("Label").Values(i))
    If level <> "L4" Then label = "heuristic"
    text = text & group.Channels("ApiID").Values(i) & " | " & _
      group.Channels("Kind").Values(i) & " | " & group.Channels("Name").Values(i) & _
      " | " & level & " | " & label & vbCrLf
  Next
  If CStr(group.Properties("level").Value) = "UNKNOWN" Then
    text = text & vbCrLf & "UNKNOWN reason: " & group.Properties("level_reason").Value & vbCrLf
  End If
  sheet.Areas("Selected repository").DisplayObj.Text = text
End Sub

Function DrsRequirementsIsRepoTable(area)
  DrsRequirementsIsRepoTable = False
  If area.Name <> "Repositories" Or area.DisplayObjType <> "ChannelTable" Then Exit Function
  If area.Sheet.Name <> "DRS Ecosystem Review" Then Exit Function
  If VarType(area.Sheet.TagTemporary) <> vbString Then Exit Function
  DrsRequirementsIsRepoTable = (area.Sheet.TagTemporary = "drs-requirements/snapshot@1")
End Function

Sub DrsRequirementsMenuShowing(area, points)
  Dim row, repositories, repository, id, point
  If Not DrsRequirementsIsRepoTable(area) Then Exit Sub
  row = area.DisplayObj.ActiveRow
  Set repositories = Data.Root.ChannelGroups("DRS Requirements Summary").Channels("Repository")
  If row < 1 Or row > repositories.Size Then Exit Sub
  repository = CStr(repositories.Values(row))
  For id = 22000 To 1 Step -1
    If Not points.IsIDUsed(id) Then
      Set point = points.Add("Show details for " & repository, id)
      point.Tag = "drs-requirements/select:" & repository
      Exit Sub
    End If
  Next
  Call DrsRequirementsRequire(False, "Cannot add the repository selection command: no free context-menu ID.")
End Sub

Sub DrsRequirementsMenuSelected(area, point)
  Const prefix = "drs-requirements/select:"
  If Not DrsRequirementsIsRepoTable(area) Then Exit Sub
  If VarType(point.Tag) <> vbString Then Exit Sub
  If Left(point.Tag, Len(prefix)) <> prefix Then Exit Sub
  Call DrsRequirementsShow(area.Sheet, Mid(point.Tag, Len(prefix) + 1))
  Call View.Refresh()
End Sub

Function DrsRequirementsHasUserCommand(callbacks, command)
  Dim pattern
  Set pattern = New RegExp
  pattern.Pattern = "(^|[^A-Za-z0-9_])" & command & "($|[^A-Za-z0-9_])"
  pattern.IgnoreCase = True
  DrsRequirementsHasUserCommand = pattern.Test("" & callbacks)
End Function
