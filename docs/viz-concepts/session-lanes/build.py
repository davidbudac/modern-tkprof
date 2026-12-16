#!/usr/bin/env python3 -I
"""template.html + data.json -> session-lanes.html (self-contained but for the fonts, read from web/src/lib/fonts)."""
import os, sys
here = os.path.dirname(os.path.abspath(sys.argv[0]))
t = open(os.path.join(here, 'template.html')).read()
d = open(os.path.join(here, 'data.json')).read()
open(os.path.join(here, 'session-lanes.html'), 'w').write(t.replace('/*DATA*/null', d))
print('wrote', os.path.join(here, 'session-lanes.html'))
