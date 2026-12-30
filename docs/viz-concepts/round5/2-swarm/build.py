"""Splices data.json into template.html and writes swarm.html (run extract.py first)."""
import os
here = os.path.dirname(os.path.abspath(__file__))
read = lambda n: open(os.path.join(here, n), encoding='utf-8').read()
data = read('data.json').replace('</', '<\\/')
open(os.path.join(here, 'swarm.html'), 'w', encoding='utf-8').write(read('template.html').replace('/*DATA*/', data, 1))
