# Draws the app icons: two loops, one going round and one recording.
# Run from the repo root: python tools/make-icons.py   (needs Pillow)
from PIL import Image, ImageDraw

BG, TRACK, GREEN, RED = (15, 20, 26), (42, 54, 72), (79, 208, 127), (229, 83, 83)

def draw(size):
    S = size * 4
    im = Image.new('RGB', (S, S), BG)
    d = ImageDraw.Draw(im)
    w = round(S * 0.055)
    for cx, cy, color, sweep in ((0.37, 0.37, GREEN, 250), (0.63, 0.63, RED, 130)):
        r = 0.17
        box = [S * (cx - r), S * (cy - r), S * (cx + r), S * (cy + r)]
        g = S * 0.03
        d.ellipse([box[0] - g, box[1] - g, box[2] + g, box[3] + g], fill=BG)
        d.ellipse(box, outline=TRACK, width=w)
        d.arc(box, -90, -90 + sweep, fill=color, width=w)
        q = S * 0.055
        d.ellipse([S * cx - q, S * cy - q, S * cx + q, S * cy + q], fill=color)
    return im.resize((size, size), Image.LANCZOS)

for name, size in (('icon-192.png', 192), ('icon-512.png', 512), ('apple-touch-icon.png', 180)):
    draw(size).save(name)
    print(name)
