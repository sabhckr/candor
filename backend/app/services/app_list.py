"""The published list of apps the optional app check looks for.

The desktop helper downloads this list, compares it with the names of running programs on
the candidate's own computer, and sends back only the ids of entries that matched. It never
sends the full list of running programs. The list is part of the monitoring agreement text,
so changing it requires a new agreement version (see `notice.py`).

Matching is by executable name only, case-insensitive, with any `.exe` suffix removed. Names
can collide (an unrelated program with the same name) and renamed copies are not found, so a
match is a fact about a program name, not about what the candidate did with it.
"""

from __future__ import annotations

from typing import Literal, NotRequired, TypedDict

AppCategory = Literal[
    "remote_control", "virtual_camera", "streaming", "ai_assistant", "system_monitor"
]

CATEGORY_LABELS: dict[AppCategory, str] = {
    "remote_control": "Remote control",
    "virtual_camera": "Virtual camera",
    "streaming": "Screen streaming",
    "ai_assistant": "AI assistant",
    "system_monitor": "System monitor (only when an exam lists it)",
}

# Why an interviewer might want to know, and the ordinary reasons the app is running.
CATEGORY_CONTEXT: dict[AppCategory, str] = {
    "remote_control": "Lets another computer see or control this one. Many people leave "
    "these running for IT support or to reach their own machines.",
    "virtual_camera": "Can replace or alter the camera image the interview receives. Also "
    "used for backgrounds, lighting fixes or a phone used as a webcam.",
    "streaming": "Can send the screen elsewhere. Also used for recording and live streaming.",
    "ai_assistant": "A chat assistant that can answer questions. Many people keep one open "
    "for everyday work.",
    "system_monitor": "Shows and stops running programs. Many people open one to see why "
    "their computer is slow.",
}


class AppEntry(TypedDict):
    id: str
    name: str
    category: AppCategory
    # Executable names per operating system, without paths or `.exe`.
    mac: list[str]
    windows: list[str]
    linux: list[str]
    # Looked for only when an exam's settings include it; never in interviews.
    optional: NotRequired[bool]


APP_LIST_VERSION = "2026-12.2"

APPS: tuple[AppEntry, ...] = (
    # Remote control
    {
        "id": "anydesk",
        "name": "AnyDesk",
        "category": "remote_control",
        "mac": ["AnyDesk"],
        "windows": ["AnyDesk"],
        "linux": ["anydesk"],
    },
    {
        "id": "teamviewer",
        "name": "TeamViewer",
        "category": "remote_control",
        "mac": ["TeamViewer", "TeamViewer_Service"],
        "windows": ["TeamViewer", "TeamViewer_Service"],
        "linux": ["teamviewer", "teamviewerd"],
    },
    {
        "id": "rustdesk",
        "name": "RustDesk",
        "category": "remote_control",
        "mac": ["RustDesk"],
        "windows": ["rustdesk"],
        "linux": ["rustdesk"],
    },
    {
        "id": "chrome_remote_desktop",
        "name": "Chrome Remote Desktop host",
        "category": "remote_control",
        "mac": ["remoting_me2me_host", "ChromeRemoteDesktopHost"],
        "windows": ["remoting_host"],
        "linux": ["chrome-remote-desktop-host", "remoting_me2me_host"],
    },
    {
        "id": "parsec",
        "name": "Parsec",
        "category": "remote_control",
        "mac": ["parsecd"],
        "windows": ["parsecd"],
        "linux": ["parsecd"],
    },
    {
        "id": "splashtop",
        "name": "Splashtop Streamer",
        "category": "remote_control",
        "mac": ["Splashtop Streamer"],
        "windows": ["SRServer"],
        "linux": ["SRServer"],
    },
    {
        "id": "vnc_server",
        "name": "VNC server",
        "category": "remote_control",
        "mac": ["vncserver"],
        "windows": ["tvnserver", "winvnc", "vncserver"],
        "linux": ["vncserver", "Xvnc", "x11vnc"],
    },
    # Virtual cameras
    {
        "id": "manycam",
        "name": "ManyCam",
        "category": "virtual_camera",
        "mac": ["ManyCam"],
        "windows": ["ManyCam"],
        "linux": [],
    },
    {
        "id": "xsplit_vcam",
        "name": "XSplit VCam",
        "category": "virtual_camera",
        "mac": [],
        "windows": ["XSplit.VCam", "XSplitVCam"],
        "linux": [],
    },
    {
        "id": "snap_camera",
        "name": "Snap Camera",
        "category": "virtual_camera",
        "mac": ["Snap Camera"],
        "windows": ["Snap Camera"],
        "linux": [],
    },
    {
        "id": "mmhmm",
        "name": "mmhmm",
        "category": "virtual_camera",
        "mac": ["mmhmm"],
        "windows": ["mmhmm"],
        "linux": [],
    },
    {
        "id": "camo",
        "name": "Camo",
        "category": "virtual_camera",
        "mac": ["Camo"],
        "windows": ["Camo"],
        "linux": [],
    },
    # Streaming
    {
        "id": "obs",
        "name": "OBS Studio",
        "category": "streaming",
        "mac": ["OBS", "obs"],
        "windows": ["obs64", "obs32"],
        "linux": ["obs"],
    },
    # AI assistants
    {
        "id": "chatgpt",
        "name": "ChatGPT desktop app",
        "category": "ai_assistant",
        "mac": ["ChatGPT"],
        "windows": ["ChatGPT"],
        "linux": [],
    },
    {
        "id": "claude",
        "name": "Claude desktop app",
        "category": "ai_assistant",
        "mac": ["Claude"],
        "windows": ["Claude"],
        "linux": [],
    },
    {
        "id": "perplexity",
        "name": "Perplexity desktop app",
        "category": "ai_assistant",
        "mac": ["Perplexity"],
        "windows": ["Perplexity"],
        "linux": [],
    },
    {
        "id": "cluely",
        "name": "Cluely",
        "category": "ai_assistant",
        "mac": ["Cluely"],
        "windows": ["Cluely"],
        "linux": [],
    },
    {
        "id": "interview_coder",
        "name": "Interview Coder",
        "category": "ai_assistant",
        "mac": ["Interview Coder"],
        "windows": ["Interview Coder"],
        "linux": [],
    },
    # System monitors: optional entries, chosen per exam.
    {
        "id": "task_manager",
        "name": "Task Manager",
        "category": "system_monitor",
        "mac": [],
        "windows": ["Taskmgr"],
        "linux": [],
        "optional": True,
    },
    {
        "id": "activity_monitor",
        "name": "Activity Monitor",
        "category": "system_monitor",
        "mac": ["Activity Monitor"],
        "windows": [],
        "linux": [],
        "optional": True,
    },
    {
        "id": "linux_system_monitor",
        "name": "System Monitor (GNOME, KDE, Xfce)",
        "category": "system_monitor",
        "mac": [],
        "windows": [],
        "linux": ["gnome-system-monitor", "plasma-systemmonitor", "ksysguard", "xfce4-taskmanager"],
        "optional": True,
    },
)

APP_IDS = frozenset(a["id"] for a in APPS)
APPS_BY_ID: dict[str, AppEntry] = {a["id"]: a for a in APPS}
# What an interview's app check looks for, and an exam's when HR chose nothing else.
DEFAULT_APP_IDS = tuple(a["id"] for a in APPS if not a.get("optional"))


def agreement_summary() -> list[dict[str, str | list[str]]]:
    """The list as the candidate reads it in the agreement: names grouped by category."""
    out: list[dict[str, str | list[str]]] = []
    for cat, label in CATEGORY_LABELS.items():
        names = [a["name"] for a in APPS if a["category"] == cat]
        if names:
            out.append({"category": label, "apps": names})
    return out
