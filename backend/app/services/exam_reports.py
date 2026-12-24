"""PDF and Excel exports of a sitting's report, and the results list of an exam.

Both render exactly the `ReportOut` the viewer was authorised to load, so an export never
contains more than the page does. The libraries are an optional extra (`reports`).
"""

from __future__ import annotations

import io
from datetime import datetime
from typing import Any

from app.core.config import get_settings
from app.models.enums import QuestionKind
from app.schemas.exams import ReportOut, SittingRowOut

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PDF = "application/pdf"
FOOTNOTE = (
    "Events describe what happened and for how long. Each is a reason to look, never proof "
    "of anything. Time per question is the time the question was open. The pass mark is a "
    "label; nothing in this report is an automatic decision."
)


class Unavailable(Exception):
    pass


def _when(v: datetime | str | None) -> str:
    if v is None:
        return ""
    if isinstance(v, str):
        return v
    return v.strftime("%Y-%m-%d %H:%M:%S UTC")


def _ms(ms: Any) -> str:
    if not isinstance(ms, int | float):
        return ""
    s = int(ms / 1000)
    return f"{s // 60} min {s % 60:02d} s"


def _summary(rep: ReportOut) -> list[tuple[str, str]]:
    r = rep.row
    out = [
        ("Candidate", r.candidate_name),
        ("Email", r.candidate_email),
        ("Exam", rep.exam_title),
        ("Role", rep.job_title),
        ("Organisation", rep.org_name),
        ("Session code", r.code),
        ("Session id", str(r.session_id)),
        ("Status", r.chip_label),
        ("Started", _when(r.started_at)),
        ("Ended", _when(r.ended_at)),
    ]
    res = rep.result
    if res:
        timing: dict[str, Any] = res.get("timing") or {}  # type: ignore[assignment]
        longest = timing.get("longest") or {}
        early = timing.get("finished_early_ms")
        awaiting: int = res.get("awaiting_marking") or 0  # type: ignore[assignment]
        out += [
            ("Marks", f"{res['marks']} of {res['total_marks']}"),
            ("Percentage", f"{res['percent']}%"),
            ("Pass mark", f"{rep.pass_mark_percent}% ({res['pass_label']})"),
        ]
        if awaiting:
            out += [
                (
                    "Written answers still to mark",
                    f"{awaiting} — the marks and percentage above cover the rest of the paper",
                )
            ]
        out += [
            ("Correct", str(res["correct"])),
            ("Wrong", str(res["wrong"])),
            ("Unanswered", str(res["unanswered"])),
            ("Minus marks", str(res["minus_marks"])),
            ("Answers changed", str(timing.get("answers_changed", ""))),
            ("Average time a question was open", _ms(timing.get("average_open_ms"))),
            (
                "Longest open question",
                f"question {longest['position'] + 1}, {_ms(longest['open_ms'])}" if longest else "",
            ),
            (
                "Finished",
                "" if early is None else f"{_ms(abs(early))} {'early' if early >= 0 else 'late'}",
            ),
        ]
    out += [
        (
            "Identity check",
            r.identity_result or ("not reviewed" if r.identity != "not_used" else "not used"),
        ),
        ("Decision", rep.decision_label),
        ("HR notes", rep.notes),
    ]
    return out


def report_xlsx(rep: ReportOut) -> bytes:
    try:
        from openpyxl import Workbook
    except ImportError as exc:  # pragma: no cover
        raise Unavailable("Excel export needs the 'reports' extra installed") from exc
    wb = Workbook()
    ws = wb.active
    ws.title = "Summary"
    for k, v in _summary(rep):
        ws.append([k, _safe(v)])
    ws.append([])
    ws.append([FOOTNOTE])
    if rep.result:
        t = wb.create_sheet("Topics")
        t.append(["Topic", "Correct", "Wrong", "Unanswered", "Marks", "Total", "Percent"])
        for row in rep.result.get("per_topic", []):  # type: ignore[attr-defined]
            t.append(
                [
                    _safe(row["topic"]),
                    row["correct"],
                    row["wrong"],
                    row["unanswered"],
                    row["marks"],
                    row["total"],
                    row["percent"],
                ]
            )
    q = wb.create_sheet("Answers")
    q.append(
        [
            "#",
            "Topic",
            "Question",
            "Answer",
            "Correct answer",
            "Result",
            "Marks",
            "Awarded",
            "Marked by",
            "Time open",
            "Changes",
        ]
    )
    for item in rep.questions:
        written = item.kind is QuestionKind.WRITTEN
        if written:
            # A written answer is the text itself; nothing marks it but a person.
            answer = item.written_answer or ""
            correct_answer = ""
            outcome = (
                "unanswered"
                if not item.written_answer
                else "awaiting marking"
                if item.awarded_marks is None
                else "marked"
            )
            awarded: Any = "" if item.awarded_marks is None else item.awarded_marks
        else:
            answer = item.options[item.chosen] if item.chosen is not None else ""
            correct_answer = item.options[item.correct] if item.correct is not None else ""
            outcome = (
                "unanswered"
                if item.chosen is None
                else "correct"
                if item.chosen == item.correct
                else "wrong"
            )
            awarded = ""
        q.append(
            [
                item.position + 1,
                _safe(item.topic),
                _safe(item.stem),
                _safe(answer),
                _safe(correct_answer),
                outcome,
                item.marks,
                awarded,
                _safe(item.marked_by),
                _ms(item.open_ms),
                item.changes,
            ]
        )
    e = wb.create_sheet("Timeline")
    e.append(["Time (server)", "Event", "Worth a look"])
    for ev in rep.events:
        e.append([_when(ev.at), _safe(ev.label), "yes" if ev.notable else ""])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _safe(v: Any) -> Any:
    """Stop a cell that starts with = + - or @ being run as a formula by the spreadsheet."""
    if isinstance(v, str) and v[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + v
    return v


def results_xlsx(exam_title: str, rows: list[SittingRowOut]) -> bytes:
    try:
        from openpyxl import Workbook
    except ImportError as exc:  # pragma: no cover
        raise Unavailable("Excel export needs the 'reports' extra installed") from exc
    wb = Workbook()
    ws = wb.active
    ws.title = "Results"
    ws.append([_safe(exam_title)])
    ws.append(["Sorting aid, not a decision. People decide."])
    ws.append(
        [
            "Candidate",
            "Email",
            "Session code",
            "Status",
            "Percent",
            "Pass mark label",
            "Decision",
            "Started",
            "Ended",
        ]
    )
    ranked = sorted(rows, key=lambda r: (r.percent is None, -(r.percent or 0.0), r.candidate_name))
    for r in ranked:
        label = (
            ""
            if r.above_pass_mark is None
            else "Above pass mark"
            if r.above_pass_mark
            else "Below pass mark"
        )
        ws.append(
            [
                _safe(r.candidate_name),
                _safe(r.candidate_email),
                r.code,
                r.chip_label,
                r.percent,
                label,
                {"advance": "Advance", "hold": "On hold", "not_advance": "Do not advance"}.get(
                    r.decision or "", "Waiting for HR"
                ),
                _when(r.started_at),
                _when(r.ended_at),
            ]
        )
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def report_pdf(rep: ReportOut) -> bytes:
    try:
        from reportlab.lib import colors
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.lib.units import mm
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    except ImportError as exc:  # pragma: no cover
        raise Unavailable("PDF export needs the 'reports' extra installed") from exc
    from xml.sax.saxutils import escape

    font = "Helvetica"
    path = get_settings().pdf_font_path
    if path:
        pdfmetrics.registerFont(TTFont("CandorReport", path))
        font = "CandorReport"
    styles = getSampleStyleSheet()
    for s in styles.byName.values():
        s.fontName = font
    body, small = styles["BodyText"], styles["Italic"]

    def para(text: Any, style: Any = body) -> Any:
        return Paragraph(escape(str(text)), style)

    def table(data: list[list[Any]], widths: list[float], header: bool = True) -> Any:
        t = Table(
            [[para(c) for c in r] for r in data], colWidths=widths, repeatRows=1 if header else 0
        )
        style = [
            ("GRID", (0, 0), (-1, -1), 0.25, colors.lightgrey),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ]
        if header:
            style.append(("BACKGROUND", (0, 0), (-1, 0), colors.whitesmoke))
        t.setStyle(TableStyle(style))
        return t

    story: list[Any] = [
        para(f"Exam report: {rep.row.candidate_name}", styles["Title"]),
        para(f"{rep.exam_title} · {rep.org_name}", styles["Heading3"]),
        Spacer(1, 4 * mm),
        table([[k, v] for k, v in _summary(rep)], [60 * mm, 110 * mm], header=False),
    ]
    if rep.result:
        story += [Spacer(1, 5 * mm), para("Results by topic", styles["Heading2"])]
        rows: list[list[Any]] = [["Topic", "Correct", "Wrong", "Unanswered", "Marks", "Percent"]]
        for r in rep.result.get("per_topic", []):  # type: ignore[attr-defined]
            rows.append(
                [
                    r["topic"],
                    r["correct"],
                    r["wrong"],
                    r["unanswered"],
                    f"{r['marks']} / {r['total']}",
                    f"{r['percent']}%",
                ]
            )
        story.append(table(rows, [50 * mm, 22 * mm, 22 * mm, 26 * mm, 28 * mm, 22 * mm]))
    written = [q for q in rep.questions if q.kind is QuestionKind.WRITTEN]
    if written:
        story += [Spacer(1, 5 * mm), para("Written answers", styles["Heading2"])]
        for item in written:
            awarded = (
                "awaiting marking"
                if item.awarded_marks is None
                else f"{item.awarded_marks:g} of {item.marks}"
                + (f", marked by {item.marked_by}" if item.marked_by else "")
            )
            story += [
                para(f"{item.position + 1}. {item.stem}", styles["Heading4"]),
                para(item.written_answer or "No answer written."),
                para(f"Marks: {awarded}", small),
            ]
            if item.mark_note:
                story.append(para(f"Marker's note: {item.mark_note}", small))
            story.append(Spacer(1, 3 * mm))
    story += [Spacer(1, 5 * mm), para("Activity timeline", styles["Heading2"])]
    notable = [
        e
        for e in rep.events
        if e.type
        not in (
            "answer_selected",
            "answer_written",
            "answer_changed",
            "question_opened",
            "first_interaction",
        )
    ]
    rows = [["Time (server)", "Event"]] + [[_when(e.at), e.label] for e in notable]
    story.append(table(rows, [50 * mm, 120 * mm]))
    if rep.exceptions:
        story += [
            Spacer(1, 5 * mm),
            para("Exceptions allowed by the hiring team", styles["Heading2"]),
        ]
        story.append(
            table(
                [["Check", "Reason"]] + [[x["check"], x["reason"]] for x in rep.exceptions],
                [50 * mm, 120 * mm],
            )
        )
    story += [Spacer(1, 6 * mm), para(FOOTNOTE, small)]
    buf = io.BytesIO()
    SimpleDocTemplate(
        buf,
        pagesize=A4,
        title=f"Exam report {rep.row.code}",
        author="Candor",
        leftMargin=18 * mm,
        rightMargin=18 * mm,
        topMargin=16 * mm,
        bottomMargin=16 * mm,
    ).build(story)
    return buf.getvalue()


def render(rep: ReportOut, fmt: str) -> tuple[bytes, str]:
    if fmt == "xlsx":
        return report_xlsx(rep), XLSX
    if fmt == "pdf":
        return report_pdf(rep), PDF
    raise KeyError(fmt)
