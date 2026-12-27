"""Draw the BobBox icon (two overlapping capital B's) at the sizes the app uses.

A white B sits behind an amber B, offset up-left; a thin gap in the background colour
separates the front letter so both stay readable at Home Screen size.
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT = Path(__file__).resolve().parent.parent / "icons"
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
BG, AMBER, WHITE = (17, 17, 17), (255, 176, 0), (244, 244, 244)
N = 1024              # draw large, then downsample for smooth edges
SIZE = 640            # letter size at N
OFFSET = (85, 55)     # how far each B is shifted from the centre
GAP = 41              # width of the dark gap around the front B (odd number, pixels at N)


def letter_mask(dx: int, dy: int) -> Image.Image:
    m = Image.new("L", (N, N), 0)
    d = ImageDraw.Draw(m)
    f = ImageFont.truetype(FONT, SIZE)
    l, t, r, b = d.textbbox((0, 0), "B", font=f)
    d.text(((N - (r - l)) / 2 - l + dx, (N - (b - t)) / 2 - t + dy), "B", font=f, fill=255)
    return m


def icon(size: int) -> Image.Image:
    im = Image.new("RGB", (N, N), BG)
    back = letter_mask(-OFFSET[0], -OFFSET[1])
    front = letter_mask(OFFSET[0], OFFSET[1])
    im.paste(WHITE, mask=back)
    im.paste(BG, mask=front.filter(ImageFilter.MaxFilter(GAP)))
    im.paste(AMBER, mask=front)
    return im.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for n in (180, 192, 512):
        icon(n).save(OUT / f"icon-{n}.png")
        print("wrote", OUT / f"icon-{n}.png")
