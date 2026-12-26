import json
from record import Timeline
def dl(**o): return "__stage.runDownload(%s)" % json.dumps(o)
SCENE = Timeline(9000, start=(1735, 520), clip=(960, 0, 640, 800), setup="__stage.mock.stage([])")
SCENE.at(500).js(dl(id="m1", name="blender-4.3.2-windows-x64.msi", total=372_000_000, ms=3700, browser="MDM"))
SCENE.at(1100).js(dl(id="i1", name="ubuntu-24.04.1-desktop-amd64.iso", total=6_114_000_000, ms=7000, browser="IDM", **{"from": 0.18, "to": 0.62}, done=False))
SCENE.at(1700).move(1290, 14, ms=550).wait(5000)
