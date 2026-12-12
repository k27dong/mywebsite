"""Usage: uv run --with fonttools==4.69.1 --with brotli==1.2.1 python -I web/integrations/cjk-fonts/fixtures/make-fonts.py <folder with NotoSerifCJKsc-*.otf>"""

import hashlib
import io
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from fontTools.ttLib import TTFont

if len(sys.argv) != 2:
    sys.exit(__doc__)
SOURCE = Path(sys.argv[1])
OUT = Path(__file__).resolve().parent
ROOT = OUT.parents[3]
ASTRO = OUT / "_astro"

SOURCES = {
    "400": "NotoSerifCJKsc-Regular.otf",
    "500": "NotoSerifCJKsc-Medium.otf",
    "600": "NotoSerifCJKsc-SemiBold.otf",
    "700": "NotoSerifCJKsc-Bold.otf",
    "800": "NotoSerifCJKsc-Black.otf",
}
FAMILY = {
    "400": "Source Han Serif",
    "500": "Source Han Serif",
    "600": "Source Han Serif",
    "700": "Source Han Serif",
    "800": "Noto Serif SC ExtraBold",
}
WEIGHT = {"400": "400", "500": "500", "600": "600", "700": "700", "800": "600 900"}
MEDIA = {"mobile": "not all and (min-width: 40rem)", "desktop": "(min-width: 40rem)"}

PAGES = {
    "a": {
        "h1": "静夜思",
        "h2": "夜来风雨声",
        "body": "春眠不觉晓",
        "note": "处处闻啼鸟",
        "strong": "花落知多少",
        "label": "床前明月光",
        "link": ("/b/", "To B"),
    },
    "b": {
        "h1": "登鹳雀楼",
        "h2": "白日依山尽",
        "body": "黄河入海流",
        "note": "欲穷千里目",
        "strong": "更上一层楼",
        "label": "举头望明月",
        "link": ("/a/", "To A"),
    },
}
# Page A sets it at 500 at both widths, so scenario 11 can find it missing at either width.
MISSING_IN_OLD = "光"

STYLE = (
    '<style data-cjk-face="%s" media="%s">@font-face{font-family:"%s";'
    'src:url("%s") format("woff2");font-weight:%s;font-style:normal;font-display:block}</style>'
)

COMMON_CSS = """
body { margin: 0; padding: 8px; font-family: Georgia, "Source Han Serif", serif; }
[data-probe] { display: inline-block; font-size: 40px; line-height: 1.25; white-space: nowrap; }
h1 { margin: 0; font-family: "Noto Serif SC ExtraBold", serif; font-weight: 800; }
h2 { margin: 0; font-weight: 600; }
p { margin: 0; }
.body { font-weight: 500; }
@media (min-width: 40rem) { .body { font-weight: 400; } }
.note { font-weight: 400; }
.label { font-weight: 500; }
strong { font-weight: 700; }
a { display: block; width: 200px; padding: 16px 0; font: 24px/1.5 Georgia, serif; }
"""


def chars_by_width(page):
    return {
        "mobile": {
            "400": page["note"],
            "500": page["body"] + page["label"],
            "600": page["h2"],
            "700": page["strong"],
            "800": page["h1"],
        },
        "desktop": {
            "400": page["body"] + page["note"],
            "500": page["label"],
            "600": page["h2"],
            "700": page["strong"],
            "800": page["h1"],
        },
    }


def cut(face, text, advance, prefix):
    codepoints = sorted({ord(c) for c in text})
    with tempfile.TemporaryDirectory() as work:
        subset = Path(work) / "subset.otf"
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "fontTools.subset",
                str(SOURCE / SOURCES[face]),
                "--unicodes=" + ",".join("U+%04X" % c for c in codepoints),
                "--name-IDs=0,1,2,3,4,5,6,13,14",
                "--layout-features=",
                "--no-hinting",
                "--desubroutinize",
                "--output-file=" + str(subset),
            ],
            check=True,
        )
        font = TTFont(subset, recalcTimestamp=False)
        cmap = font.getBestCmap()
        metrics = font["hmtx"].metrics
        for cp in codepoints:
            glyph = cmap[cp]
            metrics[glyph] = (round(advance * font["head"].unitsPerEm), metrics[glyph][1])
        font.flavor = "woff2"
        buffer = io.BytesIO()
        font.save(buffer)
        data = buffer.getvalue()
    name = "%s-%s.%s.woff2" % (prefix, face, hashlib.sha256(data).hexdigest()[:10])
    (ASTRO / name).write_bytes(data)
    return "/_astro/" + name


def prettier(text, filepath):
    return subprocess.run(
        ["pnpm", "exec", "prettier", "--stdin-filepath", filepath],
        input=text.encode(),
        cwd=ROOT,
        check=True,
        capture_output=True,
    ).stdout.decode()


def write_page(name, files, site, manifest_url):
    styles = [
        STYLE % (face, MEDIA[bucket], FAMILY[face], url, WEIGHT[face])
        for bucket in ("mobile", "desktop")
        for face, url in files[bucket].items()
    ]
    data = {"page": files, "site": site, "manifest": manifest_url}
    if name == "c":
        body = '<p>A page without Chinese.</p>\n<a href="/a/">To A</a>'
    else:
        page = PAGES[name]
        body = "\n".join(
            [
                "<h1><span data-probe>%s</span></h1>" % page["h1"],
                "<h2><span data-probe>%s</span></h2>" % page["h2"],
                '<p class="body"><span data-probe>%s</span></p>' % page["body"],
                '<p class="note"><span data-probe>%s</span></p>' % page["note"],
                "<p><strong data-probe>%s</strong></p>" % page["strong"],
                '<p class="label"><span data-probe>%s</span></p>' % page["label"],
                '<a href="%s">%s</a>' % page["link"],
            ]
        )
    html = (
        '<!doctype html>\n<html lang="%s">\n<head>\n<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width,initial-scale=1">\n%s\n'
        '<script type="application/json" id="cjk-fonts-data">%s</script>\n'
        "<script>__LOADER__</script>\n"
        "<title>%s</title>\n<style>%s</style>\n</head>\n<body>\n%s\n</body>\n</html>\n"
    ) % (
        "en" if name == "c" else "zh-CN",
        "\n".join(styles),
        json.dumps(data, ensure_ascii=False),
        name.upper(),
        COMMON_CSS,
        body,
    )
    (OUT / name).mkdir(exist_ok=True)
    (OUT / name / "index.html").write_text(prettier(html, "index.html"), encoding="utf-8")


ASTRO.mkdir(exist_ok=True)

page_files = {}
for name, page in PAGES.items():
    files = {"mobile": {}, "desktop": {}}
    cuts = {}
    for bucket, faces in chars_by_width(page).items():
        for face, text in faces.items():
            key = (face, "".join(sorted(set(text))))
            if key not in cuts:
                cuts[key] = cut(face, text, 0.9, "cjk-page")
            files[bucket][face] = cuts[key]
    page_files[name] = files

site_chars = {face: set() for face in SOURCES}
for page in PAGES.values():
    for faces in chars_by_width(page).values():
        for face, text in faces.items():
            site_chars[face] |= set(text)
site = {face: cut(face, "".join(sorted(site_chars[face])), 1.1, "cjk-site") for face in SOURCES}
old_500 = cut("500", "".join(sorted(site_chars["500"] - {MISSING_IN_OLD})), 1.2, "cjk-site")

manifest_pages = {"/%s/" % name: files for name, files in page_files.items()}
manifest_pages["/c/"] = {"mobile": {}, "desktop": {}}
manifest = prettier(json.dumps({"pages": manifest_pages}, ensure_ascii=False), "m.json")
manifest_url = "/_astro/cjk-manifest.%s.json" % hashlib.sha256(manifest.encode()).hexdigest()[:10]
(OUT / manifest_url.lstrip("/")).write_text(manifest, encoding="utf-8")

for name in ("a", "b"):
    write_page(name, page_files[name], site, manifest_url)
write_page("c", {"mobile": {}, "desktop": {}}, site, manifest_url)

print(
    json.dumps(
        {"site": site, "old500": old_500, "manifest": manifest_url, "pages": page_files},
        ensure_ascii=False,
        indent=1,
    )
)
