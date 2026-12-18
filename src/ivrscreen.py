"""ivrscreen.py — the second screen (slide screen) QR + code overlay.

Pure composition for the IVR phase: the pairing logo as the background,
with a bottom-right overlay of the pairing QR and code, in the same
placement and style as the main screen's #qr-container. The QR is
REUSED from the base64 already generated in ivr.py (never regenerated
here) — this module is Pillow-only and does NOT import qrcode.
"""

import base64
import glob
from io import BytesIO

from PIL import Image, ImageDraw, ImageFont

# Geometry, pinned to the main screen's #qr-container CSS: a flex
# column anchored bottom-right, children centered.
RIGHT_MARGIN = 50
BOTTOM_MARGIN = 70
QR_SIZE = 100
BOX_PADDING = 8
BOX_RADIUS = 8
BOX_GAP = 10
CODE_FONT_SIZE = 18
CODE_COLOR = (0x2a, 0x35, 0x50)
LINE_HEIGHT = 25  # CSS line-height 1.4 * 18px

# Pillow < 9.1 has no Image.Resampling enum.
try:
    _RESAMPLE = Image.Resampling.BICUBIC
except AttributeError:
    _RESAMPLE = Image.ANTIALIAS


def _load_code_font(size):
    """The TTF for the code text: DejaVu if present, then any TTF
    under /usr/share/fonts, then Pillow's built-in default."""
    candidates = ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]
    candidates += sorted(glob.glob("/usr/share/fonts/**/*.ttf", recursive=True))
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _decode_qr(qr_b64):
    """The QR PNG (from base64) resized to QR_SIZE×QR_SIZE — or None
    if qr_b64 is empty or fails to decode: the frame is still composed,
    just without the QR (defensive, never raises)."""
    if not qr_b64:
        return None
    try:
        img = Image.open(BytesIO(base64.b64decode(qr_b64)))
        return img.convert("RGB").resize((QR_SIZE, QR_SIZE), _RESAMPLE)
    except Exception:
        return None


def _text_size(draw, font, text):
    """(width, height, l, t): the size of text at the origin plus its
    top-left offset, so the caller can center it. textbbox for
    TrueType fonts; getsize for the bitmap default (Pillow < 10.1,
    where load_default has no getbbox)."""
    try:
        l, t, r, b = draw.textbbox((0, 0), text, font=font)
        return r - l, b - t, l, t
    except (AttributeError, ValueError):
        w, h = font.getsize(text)
        return w, h, 0, 0


def compose_frame(logo, qr_b64, code, url="", width=1280, height=720):
    """Logo background + bottom-right QR/code overlay -> JPEG bytes.

    The QR (a PNG base64 string, reused from ivr.py) sits in a white
    rounded box; below it (BOX_GAP) a white rounded box holds
    `Code: <code>` — and, when url is given, a second line `(<url>)`,
    exactly like the main screen's #pairing-info. An empty/bad qr_b64
    skips the QR, never raises.
    """
    img = Image.open(BytesIO(logo)).convert("RGB")
    if img.size != (width, height):
        img = img.resize((width, height), _RESAMPLE)
    draw = ImageDraw.Draw(img)

    font = _load_code_font(CODE_FONT_SIZE)
    lines = ["Code: {}".format(code)]
    if url:
        lines.append("({})".format(url))
    sizes = [_text_size(draw, font, line) for line in lines]

    # Code box (bottom of the column), each line centered in it.
    code_w = int(round(max(s[0] for s in sizes))) + 2 * BOX_PADDING
    code_h = len(lines) * LINE_HEIGHT + 2 * BOX_PADDING
    col_w = max(QR_SIZE + 2 * BOX_PADDING, code_w)
    right = width - RIGHT_MARGIN
    bottom = height - BOTTOM_MARGIN
    col_left = right - col_w
    code_left = col_left + (col_w - code_w) // 2
    code_top = bottom - code_h
    draw.rounded_rectangle([code_left, code_top, code_left + code_w, bottom],
                           radius=BOX_RADIUS, fill=(255, 255, 255))
    for i, (line, (tw, th, tl, tt)) in enumerate(zip(lines, sizes)):
        text_x = code_left + code_w / 2 - (tl + tw / 2)
        text_y = (code_top + BOX_PADDING + i * LINE_HEIGHT
                  + (LINE_HEIGHT - th) // 2)
        draw.text((text_x, text_y), line, font=font, fill=CODE_COLOR)

    # QR box (top of the column), the QR pasted centered in it.
    qr = _decode_qr(qr_b64)
    if qr is not None:
        qr_box = QR_SIZE + 2 * BOX_PADDING
        qr_left = col_left + (col_w - qr_box) // 2
        qr_top = code_top - BOX_GAP - qr_box
        draw.rounded_rectangle([qr_left, qr_top, qr_left + qr_box, qr_top + qr_box],
                               radius=BOX_RADIUS, fill=(255, 255, 255))
        img.paste(qr, (qr_left + BOX_PADDING, qr_top + BOX_PADDING))

    buf = BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()
