# DIAdem and Python — reference for the station

> Reference material, not a decision. It collects what NI documents about
> running Python inside DIAdem, so station decisions and scripts start from the
> canonical source instead of from memory. Everything here is a paraphrase with
> its source; when a source changes, the source wins and this page is updated.

## Sources

The page follows NI's supplemental article and every one of its *Additional
Resources* links, one level further where a link led to more DIAdem or Python
integration material. It stops where the links leave DIAdem.

| ID | Source | Read |
| --- | --- | --- |
| S1 | NI, [Integrating Python Code in NI DIAdem](https://www.ni.com/en/support/documentation/supplemental/25/integrating-python-code-in-ni-diadem.html) | 2026-12-05 |
| S2 | NI, *DIAdem and Python Version Compatibility - Apr 2026.xlsx*, linked from S1, SHA-256 `7feb7d3ff5316ebea74f3172d8cb478f2c44765bfe8f6d30c5d53f91ce789026` | 2026-12-05 |
| S3 | NI KB, [How Can I Execute an External Program from a NI DIAdem Script?](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA00Z000000kKLkSAM&l=en-US) | 2026-12-05 |
| S4 | NI KB, [How To Apply Changes on a Python Script Without Restarting NI DIAdem?](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA03q000001DttLCAS&l=en-US) | 2026-12-05 |
| S5 | NI KB, [Accessing the Output of an External Command Executed in a NI DIAdem Script](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA00Z000000kKOjSAM&l=en-US) | 2026-12-05 |
| S6 | NI KB, [Error Importing Python Module in NI DIAdem SCRIPT](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA03q000000x47ECAQ&l=en-US) | 2026-12-05 |
| S7 | NI KB, [Python Has Failed To Initialize in DIAdem](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA03q000000wxMvCAI&l=en-US) | 2026-12-05 |
| S8 | NI KB, [Debugging DIAdem User Dialogs (SUD) and DataPlugins](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA00Z0000019N1nSAE&l=en-US) | 2026-12-05 |
| S9 | NI KB, [Editing the PATH Environment Variable for TestStand's Python Adapter](https://knowledge.ni.com/KnowledgeArticleDetails?id=kA03q000000YITnCAO&l=en-US) (the PATH link `kA00Z000000g0jjSAA` redirects here) | 2026-12-05 |
| S10 | NI, [DIAdem editions](https://www.ni.com/en/shop/data-acquisition-and-control/application-software-for-data-acquisition-and-control-category/what-is-diadem/select-edition.html) and *Automate Your Processes in DIAdem* | 2026-12-05 |
| H | DIAdem 2026 help, shipped with the product (topic paths below are inside the `.chm` files) | 2026-12-05 |

The `ni.com/docs` pages that S1 links render in the browser only, so this page
cites the same topics from the installed help (H) instead.

## 1. Which Python versions DIAdem supports

From S1 and S2. "venv" means DIAdem also runs the script inside a Python
virtual environment.

| DIAdem | Python supported | With venv |
| --- | --- | --- |
| 2020, 2020 SP1 | 3.6–3.7 | no |
| 2021, 2021 SP1, 2022 Q2 | 3.6–3.9 | no |
| 2022 Q4, 2023 Q2 | 3.6–3.10 | no |
| 2023 Q4 | 3.6–3.11 | no |
| 2024 Q2, 2024 Q4 | 3.6–3.12 | no |
| 2025 Q2, 2025 Q4, 2026 Q2, 2026 Q4 | 3.6–3.13 | 3.8–3.13 |

- The 2026 Q4 row is in S1's table but not in S2 (dated April 2026).
- Neither source lists Python 3.14 for any DIAdem version.
- DIAdem 2022 Q4 and earlier installed their own Python. From 2023 Q2 DIAdem
  does not install Python; you install it yourself (S1).
- DIAdem 2018 and later are offered in 64-bit only (S10; S7 says 2019 and later). Python must match DIAdem's bitness, so it must be 64-bit (S7).

## 2. How DIAdem chooses the Python it runs

- **Settings»DIAdem Settings»SCRIPT** has the Python installation choice
  (H: `DlgScript/Script_dlg_menu/dlgconfauto_dialog.htm`):
  - *Standard*: the NI Python that older DIAdem versions installed.
  - *Automatic*: DIAdem searches the operating system's paths.
  - *User-defined*: a path you give. If that path is not valid, DIAdem falls
    back to the search.
- S1 gives the order as: the Python in the SCRIPT setting, then the one on
  `PATH`, then the one DIAdem bundled.
- Once Python has loaded, a change to this setting takes effect only after
  DIAdem restarts (H).
- Settings are kept only if they are saved in the desktop file (H).
- Scripts can read the choice:
  - `ApplicationPythonInstallPath`, alias `PythonInstallPath`: a string that
    scripts can read and write (H: `VarOff/ApplicationPythonInstallPath.htm`).
  - `IsAvailPython`: a read-only boolean that is true when a Python is
    available (H: `VarOff/IsAvailPython.htm`).

## 3. Installing modules

DIAdem needs the **PyWin32** module (S1, S7). There are three ways to install a
module (S1, H):

1. **Install / Update Module.** Type the module name in the SCRIPT settings and
   click *Install / Update Module*. DIAdem runs pip in the current Python
   environment, in a command window.
2. **From a script.** Run pip as a subprocess. S1's example calls a bare
   `pip`, which Windows finds through `PATH`. That may be a different Python
   from the one DIAdem selected, for example when DIAdem uses a venv. Run the
   selected environment's own `python.exe -m pip install …` instead.
3. **By hand.** Open an administrator command prompt in the `Scripts` folder of
   that Python and run pip there.

Install Python in a folder that the user can write to, and put it on `PATH`
(H: `GenScript/GenScript/GenScript_Python.htm`).

## 4. How Python scripts behave in DIAdem

From H (`GenScript/GenScript/GenScript_Python.htm` and
`GenScript_Python_scripts.htm`) and S4:

**Running scripts**

- A new Python script starts with a generated header that imports the DIAdem
  module, which provides the `Application` object (`dd`).
  - From DIAdem 2025 Q2 the header also supports virtual environments.
  - Scripts written before 2025 Q2 need the new header to run or be debugged
    in a venv (H: `ProcScript/ProcScript/ProcScript_VSCode_setup.htm`).
- `print()` writes to the Watch area.
- VBS starts a Python script with `ScriptStart`.
- User commands may be written in Python.
- The Script Profiler does not support Python.

**State between runs**

- Python runs inside the DIAdem process. Global variables and imported modules
  survive from one run to the next.
- After you edit a module, reload it with `importlib.reload` (S4).
- `<ESC>` may not stop a tight loop or a running DLL call.

**Calling the DIAdem API**

- Parameters that a command returns (out parameters) are not supported. For
  example, `dd.Portal.GetFloatingPos(dTop, dLeft)` fails.
- DIAdem arrays stay 1-based, for example `dd.HICRes[1,1]`.
- Collection access gets an implicit `Item`, so `dd.Report.Sheets(1)` works.
- Write every optional parameter; pass `""` for an empty text value.
- Always write the parentheses on calls.

**Layouts**

- NI recommends designing REPORT (`.tdr`) and VIEW (`.tdv`) layouts
  interactively, then loading them from the script with `LoadLayout`.

## 5. Python in VIEW, SUD and DataPlugins

**Python Graphic in VIEW** (H: `GenView/genview/VIEW_PythonGraphic.htm`)

- A VIEW area of display type *Python Graphic* shows an image that a Python
  script picks or makes for the current cursor position.
  - The image can come from a plotting library or from an image export of a
    REPORT layout.
  - The script is called again each time the cursor reaches a new point.
- The script must define `ON_INIT_SCRIPTGRAPHIC`,
  `ON_CURSORCHANGED_SCRIPTGRAPHIC`, `ON_CONFIGURE_SCRIPTGRAPHIC` and
  `ON_DEINIT_SCRIPTGRAPHIC`.
- Each Python Graphic area runs in its own DIAdem worker. This has three
  consequences:
  - The worker cannot reach the main instance's loaded data through `Data`, or
    the VIEW layout and its cursor through `View`. The cursor values arrive as
    function arguments.
  - Logging with `dd.print` does not work there; use `dd.DBM` to write to a
    debug window.
  - In VIEW, F5 restarts the worker and reloads the area.

**Python user dialog boxes (SUD)**
(H: `sud_python.htm`, `ProcSud/ProcSud/ProcSud_PythonTkinter.htm`)

- New in DIAdem 2026, and a **preview feature** that must be switched on in
  the settings.
- A dialog is a `.py` file with two parts:
  - a class that extends `DIAdemDialogBase` from `DIAdemSudDialog.py`, which
    ships beside `DIAdem.exe`;
  - a module-level `create_dialog(dialog_name)` factory.
- The class implements `GetDialogHwnd`, `IsValid`, `Show` and `WaitForClose`.
- VBS opens the dialog with `SUDDlgShow`, `SUDDlgCreate` or `SUDDlgCreateEx`,
  passing the `.py` file where a `.sud` file would go.
- The dialog needs PyWin32 and any GUI toolkit; tkinter needs no extra install.
- Classic SUD dialogs stay VBS.

**Python DataPlugins**
(H: `ExplOff/Examples/Example_PyCSV_DataPlugin.htm`)

- A Python DataPlugin is a `.py` file registered through a `.uri` file. It
  defines:
  - `read_store`, which returns the file as a dictionary with its metadata as
    properties;
  - `read_channel_length`;
  - `read_channel_values`.

## 6. Debugging

**Python scripts** (H: `ProcScript/ProcScript/ProcScript_VSCode_setup.htm`)

- DIAdem's internal debugger does not debug Python; use an external one.
- With *Use External Debugger* switched on, DIAdem waits until the debugger
  attaches before it runs the script.
- Setup:
  1. Install `debugpy` with *Install / Update Module*.
  2. In VS Code, install the Python extension and create a *Remote Attach*
     `launch.json` for `localhost:5678`, with
     `"remoteRoot": "${workspaceFolder}"`.
- *Insert Breakpoint* in DIAdem writes `debugpy.breakpoint()` into the script.
- Start the script in DIAdem, then press F5 in VS Code.

**VBS SUDs and DataPlugins** (S8)

- The internal debugger does not cover these either.
- From DIAdem 2019, switch on *Use External Debugger* and put a `stop`
  statement in the code. Visual Studio, installed with the Just-In-Time
  debugger component, then attaches.
- DIAdem 2018 and earlier set the `JITDebug` registry value instead.

## 7. Running external programs from a script

These use the Windows Script Host `WScript.Shell` object.

- **`Run`** (S3) starts a program and returns at once. Pass `true` as the third
  argument to wait for it, for example `Run "x", 1, true`.
- **`Exec`** (S5) also starts a program and gives access to its output.
  - S5's example polls `Status` (0 while running, 1 when done), then reads
    `StdOut.ReadAll`.
  - Built-in shell commands need `cmd /c`.
  - Caution (not from S5): that pattern suits small output only. A child that
    fills its stdout or stderr pipe blocks until someone reads it, so `Status`
    never reaches 1. For verbose commands, read the streams while the process
    runs, or redirect both streams to files and use `Run` with wait.

## 8. When Python does not start

Two failures are common: *Python has failed to initialize* (S7) and
`ModuleNotFoundError` (S6). Check these, in order:

1. **Bitness.** Python must be 64-bit.
2. **The Python itself.** A supported version (section 1) is installed, with
   PyWin32.
3. **PATH.** Python is on `PATH`, in the user or the system variables (S9:
   add both the Python folder and its `Scripts` folder).
   - `where python` shows which Python is found first.
   - The Windows *App execution aliases* for `python.exe` from WindowsApps can
     hide the real one; switch them off.
4. **The SCRIPT setting.** It points at the intended Python.
5. **Restart DIAdem.** Some cases also need DIAdem run once as administrator.

## 9. Editions

- Running scripts works in every edition.
- Writing scripts and SUD dialogs needs **Advanced** or **Professional**; Base
  only runs scripts that already exist (S10).
- The script recorder writes scripts from interactive steps (S10).

## 10. What this means for the station

These are findings for station decisions, not decisions themselves.

- **Pin the Python version.** On the station, use a 64-bit Python from 3.8 to
  3.13 in a venv, chosen with the *User-defined* setting.
  - On the workstation where this page was written, the only installed Python
    is 3.14, which NI does not list.
  - Its folder is not on `PATH`. `PATH` holds only the WindowsApps alias and
    the Python install manager's launchers, so *Automatic* has nothing
    supported to find there.
  - Before the first station script runs on the laptop, do the section 8
    checks there: `where python`, and the App execution aliases.
- **Record the environment.** A station script should:
  - check `IsAvailPython` before relying on Python;
  - record `ApplicationPythonInstallPath` with its outputs;
  - reload changed station modules with `importlib.reload`, because Python
    state survives between runs.
- **Frame pictures at the cursor (ADR-0007).** ADR-0007 chose a plain Graphic
  area. Its `FileName` is set by a user command on `OnCursorChanged`, which
  runs in the main DIAdem instance and can use the loaded frame channels. The
  worker limits above apply only if a later decision switches to a Python
  Graphic area. That area receives the cursor values only, so its frame lookup
  would have to work from the cursor time and files on disk.
- **No station SUD in Python yet.** Python SUD dialogs are a preview in
  DIAdem 2026, so station dialogs stay classic (VBS) SUDs until NI releases
  them.
- **The converter is unaffected.** The converter stays in Node.js (ADR-0003).
  DIAdem reads its TDMS file with the built-in TDMS DataPlugin (ADR-0002), so
  no Python DataPlugin is needed.
- **Edition on the laptop.** Writing and changing station scripts needs
  DIAdem Advanced or Professional there.
