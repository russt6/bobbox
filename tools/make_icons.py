"""Draw the BobBox icon (a record with an amber label) at the sizes the app uses."""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "icons"

def icon(size: int) -> Image.Image:
    s = 4 * size  # draw large, then downsample for smooth edges
    im = Image.new("RGB", (s, s), "#111111")
    d = ImageDraw.Draw(im)
    c, r = s / 2, s * 0.40
    d.ellipse([c - r, c - r, c + r, c + r], fill="#262626")
    for f in (0.92, 0.80, 0.68, 0.56):  # grooves
        rr = r * f
        d.ellipse([c - rr, c - rr, c + rr, c + rr], outline="#3a3a3a", width=max(2, s // 160))
    lr = r * 0.38
    d.ellipse([c - lr, c - lr, c + lr, c + lr], fill="#ffb000")
    hr = r * 0.06
    d.ellipse([c - hr, c - hr, c + hr, c + hr], fill="#111111")
    return im.resize((size, size), Image.LANCZOS)

if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for n in (180, 192, 512):
        icon(n).save(OUT / f"icon-{n}.png")
        print("wrote", OUT / f"icon-{n}.png")
