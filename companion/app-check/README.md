# Candor app check helper

An optional helper for interviews where HR turned on the **app check**. It runs on the
candidate's own computer for the length of the interview and is listed in the monitoring
agreement the candidate accepts before the interview.

## What it sends

Only the ids of entries on the [published app list](../../backend/app/services/app_list.py)
that are running, for example `["anydesk"]`. The list covers remote control, virtual camera,
screen streaming and AI assistant apps. The helper compares program names on the computer
itself and prints every change it sends. It never sends other program names, window titles,
files, keystrokes, the screen or browsing history.

A match is a fact about a program name: many people leave remote-support or AI apps running
for ordinary reasons, and a different program with the same name is matched too. Interviewers
see "Listed app running: AnyDesk (remote control)" with those reasons, never a judgement.

## Run it

Python 3.10 or newer, standard library only. Nothing to install.

```bash
python3 candor_app_check.py --server https://candor.example.com
```

Type the 8-digit code shown in the interview room. To see what it would send without
connecting:

```bash
python3 candor_app_check.py --server https://candor.example.com --preview
```

It stops by itself when the interview room closes or the agreement is withdrawn. Ctrl+C stops
it at any time; interviewers then see "App check stopped by the candidate".

## How it reads running programs

| System | Source |
| --- | --- |
| macOS | `ps -axo comm=` |
| Windows | `tasklist /fo csv /nh` |
| Linux | `/proc/<pid>/comm` and the first argument in `/proc/<pid>/cmdline` |

Names are compared without path or `.exe`, case-insensitive.

## Standalone binaries

CI builds a one-file binary for Linux, macOS and Windows with PyInstaller (job
`app-check-binaries`, uploaded as workflow artifacts), so candidates don't need Python.
To build one yourself:

```bash
cd companion/app-check
python3 -m venv .build && .build/bin/pip install -r requirements-build.txt
.build/bin/pyinstaller --onefile --name candor-app-check candor_app_check.py
./dist/candor-app-check --version
```

## Not done yet

* **Signing.** The binaries are unsigned, so macOS Gatekeeper and Windows SmartScreen warn
  before they run. Signing needs the organisation's Apple Developer ID (plus notarisation)
  and a Windows code-signing certificate, added to CI as secrets.
* **Offering the binaries in the interview room.** The room still offers the readable
  script; once signed builds exist they should be published and linked per system.
