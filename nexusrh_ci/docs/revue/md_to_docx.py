# -*- coding: utf-8 -*-
"""
Convertit un document de revue Markdown (docs/revue/*.md) en Word (.docx) à côté.

Le .md reste la source : on régénère le .docx après chaque modification, pour que
la version Word (fichier opérationnel du relecteur) ne soit jamais en retard.

Couvre le sous-ensemble utilisé par ces documents : titres #/##/###, paragraphes,
citations (>), listes à puces (dont cases [ ]), listes numérotées, tableaux pipe,
blocs de code ```, gras **…** et code `…` en ligne.

Usage :  python docs/revue/md_to_docx.py docs/revue/REVUE-FACTURATION-ABONNEMENTS.md
Dépendance : python-docx.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

NAVY = RGBColor(0x1E, 0x3A, 0x5F)
GREY = RGBColor(0x55, 0x55, 0x55)
WHITE = RGBColor(0xFF, 0xFF, 0xFF)
CODE_FONT = "Consolas"
INLINE = re.compile(r"(\*\*[^*]+\*\*|`[^`]+`)")
SPECIAL = re.compile(r"^(#|>|\||```|[-*]\s|\d+\.\s)")


def add_inline(paragraph, text: str, size: float = 10.5, color: RGBColor | None = None) -> None:
    """Ajoute `text` au paragraphe en interprétant **gras** et `code`."""
    for part in INLINE.split(text):
        if not part:
            continue
        is_code = part.startswith("`") and part.endswith("`")
        if part.startswith("**") and part.endswith("**"):
            run = paragraph.add_run(part[2:-2])
            run.bold = True
        elif is_code:
            run = paragraph.add_run(part[1:-1])
            run.font.name = CODE_FONT
            run.font.color.rgb = NAVY
        else:
            run = paragraph.add_run(part)
        run.font.size = Pt(size)
        if color is not None and not is_code:
            run.font.color.rgb = color


def shade(cell, hex_fill: str) -> None:
    props = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_fill)
    props.append(shd)


def add_table(doc, rows: list[list[str]]) -> None:
    header, body = rows[0], rows[1:]
    table = doc.add_table(rows=1 + len(body), cols=len(header))
    table.style = "Table Grid"
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    for r, cells in enumerate([header, *body]):
        for c in range(len(header)):
            para = table.rows[r].cells[c].paragraphs[0]
            add_inline(para, cells[c] if c < len(cells) else "", size=9.5)
            if r == 0:
                shade(table.rows[r].cells[c], "1E3A5F")
                for run in para.runs:
                    run.bold = True
                    run.font.color.rgb = WHITE
    doc.add_paragraph()


def split_row(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def convert(src: Path) -> Path:
    lines = src.read_text(encoding="utf-8").splitlines()
    doc = Document()
    doc.styles["Normal"].font.name = "Calibri"
    doc.styles["Normal"].font.size = Pt(10.5)
    for section in doc.sections:
        footer = section.footer.paragraphs[0]
        footer.text = f"NexusRH CI · OpenLab Consulting · généré depuis {src.name}"
        for run in footer.runs:
            run.font.size = Pt(8)
            run.font.color.rgb = GREY

    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if stripped.startswith("```"):
            block = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                block.append(lines[i])
                i += 1
            run = doc.add_paragraph().add_run("\n".join(block))
            run.font.name = CODE_FONT
            run.font.size = Pt(8.5)
            i += 1
            continue
        if stripped.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                if not re.fullmatch(r"\|?[\s:|-]+\|?", lines[i].strip()):
                    rows.append(split_row(lines[i]))
                i += 1
            add_table(doc, rows)
            continue
        heading = re.match(r"^(#{1,3})\s+(.*)$", stripped)
        if heading:
            level = len(heading.group(1))
            h = doc.add_heading(level=0 if level == 1 else level - 1)
            add_inline(h, heading.group(2), size={1: 20, 2: 15, 3: 12.5}[level], color=NAVY)
        elif stripped.startswith(">"):
            add_inline(doc.add_paragraph(), stripped.lstrip(">").strip(), size=9.5, color=GREY)
        elif re.match(r"^[-*]\s+\[[ xX]\]\s+", stripped):
            add_inline(doc.add_paragraph(style="List Bullet"),
                       "☐ " + re.sub(r"^[-*]\s+\[[ xX]\]\s+", "", stripped))
        elif re.match(r"^[-*]\s+", stripped):
            add_inline(doc.add_paragraph(style="List Bullet"), re.sub(r"^[-*]\s+", "", stripped))
        elif re.match(r"^\d+\.\s+", stripped):
            add_inline(doc.add_paragraph(style="List Number"), re.sub(r"^\d+\.\s+", "", stripped))
        elif stripped:
            text = [stripped]
            while i + 1 < len(lines) and lines[i + 1].strip() and not SPECIAL.match(lines[i + 1].strip()):
                i += 1
                text.append(lines[i].strip())
            add_inline(doc.add_paragraph(), " ".join(text))
        i += 1

    out = src.with_suffix(".docx")
    doc.save(out)
    return out


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage : python md_to_docx.py <fichier.md>")
    print("OK ->", convert(Path(sys.argv[1])))
