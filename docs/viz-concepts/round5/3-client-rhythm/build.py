#!/usr/bin/env python3.12
"""Splices data.json into template.html and writes rhythm.html."""
from pathlib import Path

here = Path(__file__).parent
data = (here / "data.json").read_text().replace("</", "<\\/")
(here / "rhythm.html").write_text((here / "template.html").read_text().replace("/*DATA*/", data))
