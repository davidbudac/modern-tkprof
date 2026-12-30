from pathlib import Path
import json
h = Path(__file__).parent
data = json.dumps(json.loads((h / 'data.json').read_text()), separators=(',', ':')).replace('</', '<\\/')
(h / 'objects.html').write_text((h / 'template.html').read_text().replace('/*DATA*/', data))
