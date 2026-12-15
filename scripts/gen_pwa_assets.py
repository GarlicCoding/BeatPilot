"""Generate BeatPilot PWA icons + social preview (original artwork, Pillow only).

Usage: python scripts/gen_pwa_assets.py   (writes into game/public/)
Motif: four lanes with falling notes (cyan / off-white) above a red judge line on #0b0f1a.
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

BG = (11, 15, 26)
CYAN = (76, 201, 240)
WHITE = (241, 250, 238)
RED = (255, 77, 109)
SEP = (31, 42, 68)
ROOT = Path(__file__).resolve().parent.parent / "game" / "public"
SS = 4  # supersampling factor

# Motif in a 100x100 design space: (lane, y_center) for note heads; one hold in lane 2.
NOTES = [(0, 30), (1, 50), (3, 18), (2, 66)]
HOLD = (2, 22, 66)  # lane, y_top, y_head


def lane_color(i: int) -> tuple[int, int, int]:
    return CYAN if i in (0, 3) else WHITE


def mix(fg, bg, a):
    return tuple(round(a * f + (1 - a) * b) for f, b in zip(fg, bg))


def draw_motif(d: ImageDraw.ImageDraw, ox: float, oy: float, s: float, glow: bool = True) -> None:
    """Draw the 4-lane motif inside the square (ox, oy, ox+s, oy+s)."""
    u = s / 100.0
    lane_w = 18 * u
    x0 = ox + 14 * u  # lanes span 14..86

    def lx(i):
        return x0 + i * lane_w

    for b in range(5):
        x = lx(b)
        d.rectangle([x - 0.6 * u, oy + 8 * u, x + 0.6 * u, oy + 84 * u], fill=SEP)
    lane, yt, yh = HOLD
    body = mix(lane_color(lane), BG, 0.45)
    d.rounded_rectangle([lx(lane) + 5 * u, oy + yt * u, lx(lane) + 13 * u, oy + yh * u],
                        radius=2 * u, fill=body)
    for lane, yc in NOTES:
        d.rounded_rectangle([lx(lane) + 2 * u, oy + (yc - 3.5) * u,
                             lx(lane) + 16 * u, oy + (yc + 3.5) * u],
                            radius=2 * u, fill=lane_color(lane))
    # judge line + "hit" spark on lane 2
    d.rounded_rectangle([x0 - 2 * u, oy + 74 * u, lx(4) + 2 * u, oy + 78 * u], radius=2 * u, fill=RED)


def icon(size: int, pad_frac: float, rounded: bool) -> Image.Image:
    S = size * SS
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if rounded:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=BG + (255,))
    else:
        d.rectangle([0, 0, S, S], fill=BG + (255,))
    # soft glow behind judge line
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    inner = S * (1 - 2 * pad_frac)
    ox = oy = S * pad_frac
    gd.ellipse([ox + inner * 0.1, oy + inner * 0.64, ox + inner * 0.9, oy + inner * 0.88],
               fill=RED + (90,))
    glow = glow.filter(ImageFilter.GaussianBlur(S * 0.05))
    if rounded:
        mask = Image.new("L", (S, S), 0)
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)
        glow.putalpha(Image.composite(glow.getchannel("A"), Image.new("L", (S, S), 0), mask))
    img = Image.alpha_composite(img, glow)
    draw_motif(ImageDraw.Draw(img), ox, oy, inner)
    return img.resize((size, size), Image.LANCZOS)


def font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    cands = ["/usr/share/fonts/truetype/google-fonts/Poppins-Bold.ttf" if bold else
             "/usr/share/fonts/truetype/google-fonts/Poppins-Regular.ttf",
             "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else
             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]
    for c in cands:
        if Path(c).exists():
            return ImageFont.truetype(c, size)
    return ImageFont.load_default(size)


def og_image() -> Image.Image:
    W, H = 1200, 630
    S = SS // 2
    img = Image.new("RGBA", (W * S, H * S), BG + (255,))
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([80 * S, 330 * S, 560 * S, 640 * S], fill=RED + (70,))
    gd.ellipse([620 * S, -120 * S, 1300 * S, 360 * S], fill=CYAN + (40,))
    img = Image.alpha_composite(img, glow.filter(ImageFilter.GaussianBlur(70 * S)))
    d = ImageDraw.Draw(img)
    draw_motif(d, 70 * S, 60 * S, 520 * S)
    tx = 600 * S
    d.text((tx, 200 * S), "BeatPilot", font=font(112 * S), fill=WHITE)
    d.rectangle([tx + 4 * S, 345 * S, tx + 120 * S, 351 * S], fill=RED)
    d.text((tx, 372 * S), "A rhythm game that", font=font(40 * S, False), fill=CYAN)
    d.text((tx, 422 * S), "AI learns to play", font=font(40 * S, False), fill=CYAN)
    return img.resize((W, H), Image.LANCZOS).convert("RGB")


def favicon_svg() -> str:
    parts = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">',
             f'<rect width="100" height="100" rx="22" fill="#0b0f1a"/>']
    for b in range(5):
        parts.append(f'<rect x="{13.4 + b * 18:g}" y="8" width="1.2" height="76" fill="#1f2a44"/>')
    lane, yt, yh = HOLD
    parts.append(f'<rect x="{14 + lane * 18 + 5}" y="{yt}" width="8" height="{yh - yt}" rx="2" '
                 f'fill="#{"%02x%02x%02x" % mix(lane_color(lane), BG, 0.45)}"/>')
    for lane, yc in NOTES:
        c = "#4cc9f0" if lane in (0, 3) else "#f1faee"
        parts.append(f'<rect x="{14 + lane * 18 + 2}" y="{yc - 3.5:g}" width="14" height="7" rx="2" fill="{c}"/>')
    parts.append('<rect x="12" y="74" width="76" height="4" rx="2" fill="#ff4d6d"/>')
    parts.append("</svg>")
    return "\n".join(parts) + "\n"


def main() -> None:
    out = ROOT / "icons"
    out.mkdir(parents=True, exist_ok=True)
    icon(192, 0.08, True).save(out / "icon-192.png", optimize=True)
    icon(512, 0.08, True).save(out / "icon-512.png", optimize=True)
    # maskable: full-bleed background, motif inside the 80% safe zone (pad 12%)
    icon(512, 0.14, False).convert("RGB").save(out / "icon-maskable-512.png", optimize=True)
    icon(192, 0.14, False).convert("RGB").save(out / "icon-maskable-192.png", optimize=True)
    # apple-touch: opaque square (iOS rounds corners itself)
    icon(180, 0.10, False).convert("RGB").save(out / "apple-touch-icon.png", optimize=True)
    icon(32, 0.04, True).save(out / "favicon-32.png", optimize=True)
    (out / "favicon.svg").write_text(favicon_svg(), encoding="utf-8")
    og_image().save(ROOT / "og-image.png", optimize=True)
    print("wrote icons + og-image to", ROOT)


if __name__ == "__main__":
    main()
