import os
h = os.path.dirname(os.path.abspath(__file__))
t = open(f"{h}/template.html").read()
open(f"{h}/cursors.html", "w").write(t.replace("/*DATA*/", open(f"{h}/data.json").read().replace("</", "<\\/")))
