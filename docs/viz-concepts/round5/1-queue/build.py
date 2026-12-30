#!/usr/bin/env python3.12
"""Splice data.json into template.html and write queue.html."""
from pathlib import Path

here = Path(__file__).parent
data = (here / 'data.json').read_text().replace('</', '<\\/')
(here / 'queue.html').write_text((here / 'template.html').read_text().replace('/*DATA*/', data))
