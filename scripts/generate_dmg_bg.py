"""Generate HiDPI macOS DMG background artwork for Klear using native AppKit/Quartz."""

from __future__ import annotations

from pathlib import Path

import AppKit
import Quartz


LOGICAL_W = 660.0
LOGICAL_H = 420.0


def _rgba(hex_rgb: int, alpha: float = 1.0) -> AppKit.NSColor:
    r = ((hex_rgb >> 16) & 0xFF) / 255.0
    g = ((hex_rgb >> 8) & 0xFF) / 255.0
    b = (hex_rgb & 0xFF) / 255.0
    return AppKit.NSColor.colorWithCalibratedRed_green_blue_alpha_(r, g, b, alpha)


def _draw_radial_glow(
    ctx: object,
    cx: float,
    cy: float,
    radius: float,
    color_hex: int,
    peak_alpha: float,
) -> None:
    cs = Quartz.CGColorSpaceCreateDeviceRGB()
    r = ((color_hex >> 16) & 0xFF) / 255.0
    g = ((color_hex >> 8) & 0xFF) / 255.0
    b = (color_hex & 0xFF) / 255.0
    colors = [
        Quartz.CGColorCreate(cs, [r, g, b, peak_alpha]),
        Quartz.CGColorCreate(cs, [r, g, b, peak_alpha * 0.35]),
        Quartz.CGColorCreate(cs, [r, g, b, 0.0]),
    ]
    grad = Quartz.CGGradientCreateWithColors(cs, colors, [0.0, 0.45, 1.0])
    Quartz.CGContextSaveGState(ctx)
    Quartz.CGContextDrawRadialGradient(
        ctx,
        grad,
        Quartz.CGPointMake(cx, cy),
        0.0,
        Quartz.CGPointMake(cx, cy),
        radius,
        Quartz.kCGGradientDrawsAfterEndLocation,
    )
    Quartz.CGContextRestoreGState(ctx)


def _draw_centered_text(
    text: str,
    center_x: float,
    y_top: float,
    font_size: float,
    weight: float,
    color: AppKit.NSColor,
    letter_spacing: float = 0.0,
) -> None:
    font = AppKit.NSFont.systemFontOfSize_weight_(font_size, weight)
    para = AppKit.NSMutableParagraphStyle.alloc().init()
    para.setAlignment_(AppKit.NSTextAlignmentCenter)
    attrs = {
        AppKit.NSFontAttributeName: font,
        AppKit.NSForegroundColorAttributeName: color,
        AppKit.NSParagraphStyleAttributeName: para,
        AppKit.NSKernAttributeName: letter_spacing,
    }
    astr = AppKit.NSAttributedString.alloc().initWithString_attributes_(text, attrs)
    sz = astr.size()
    rect = AppKit.NSMakeRect(
        center_x - 280.0,
        LOGICAL_H - y_top - sz.height * 0.5,
        560.0,
        sz.height + 6.0,
    )
    astr.drawInRect_(rect)


def _draw_drop_zone(cx: float, cy: float, size: float = 156.0, radius: float = 28.0) -> None:
    rect = AppKit.NSMakeRect(cx - size * 0.5, cy - size * 0.5, size, size)
    path = AppKit.NSBezierPath.bezierPathWithRoundedRect_xRadius_yRadius_(rect, radius, radius)

    # Subtle outer halo
    halo_rect = AppKit.NSInsetRect(rect, -2.0, -2.0)
    halo = AppKit.NSBezierPath.bezierPathWithRoundedRect_xRadius_yRadius_(halo_rect, radius + 2.0, radius + 2.0)
    _rgba(0x818CF8, 0.06).setStroke()
    halo.setLineWidth_(3.0)
    halo.stroke()

    # Frosted dark-glass interior
    _rgba(0xFFFFFF, 0.045).setFill()
    path.fill()

    # Crisp specular border
    _rgba(0xFFFFFF, 0.14).setStroke()
    path.setLineWidth_(1.0)
    path.stroke()


def _draw_arrow(ctx: object, cx: float, cy: float) -> None:
    x0 = cx - 42.0
    x1 = cx + 42.0
    tip = 10.0

    # Soft ambient glow behind arrow
    _draw_radial_glow(ctx, cx, cy, 56.0, 0x38BDF8, 0.14)

    # Gradient shaft
    Quartz.CGContextSaveGState(ctx)
    cs = Quartz.CGColorSpaceCreateDeviceRGB()
    colors = [
        Quartz.CGColorCreate(cs, [0.506, 0.549, 0.973, 0.45]),  # #818cf8
        Quartz.CGColorCreate(cs, [0.220, 0.741, 0.973, 0.92]),  # #38bdf8
        Quartz.CGColorCreate(cs, [0.404, 0.910, 0.976, 0.98]),  # #67e8f9
    ]
    grad = Quartz.CGGradientCreateWithColors(cs, colors, [0.0, 0.55, 1.0])

    shaft_path = Quartz.CGPathCreateMutable()
    Quartz.CGPathMoveToPoint(shaft_path, None, x0, cy)
    Quartz.CGPathAddLineToPoint(shaft_path, None, x1 - 2.0, cy)
    stroked = Quartz.CGPathCreateCopyByStrokingPath(
        shaft_path,
        None,
        2.4,
        Quartz.kCGLineCapRound,
        Quartz.kCGLineJoinRound,
        1.0,
    )
    Quartz.CGContextAddPath(ctx, stroked)
    Quartz.CGContextClip(ctx)
    Quartz.CGContextDrawLinearGradient(
        ctx,
        grad,
        Quartz.CGPointMake(x0, cy),
        Quartz.CGPointMake(x1, cy),
        0,
    )
    Quartz.CGContextRestoreGState(ctx)

    # Arrowhead chevron
    head = AppKit.NSBezierPath.bezierPath()
    head.moveToPoint_((x1 - tip, cy + tip * 0.72))
    head.lineToPoint_((x1, cy))
    head.lineToPoint_((x1 - tip, cy - tip * 0.72))
    head.setLineWidth_(2.4)
    head.setLineCapStyle_(AppKit.NSLineCapStyleRound)
    head.setLineJoinStyle_(AppKit.NSLineJoinStyleRound)
    _rgba(0x67E8F9, 0.98).setStroke()
    head.stroke()


def render_bg(out_path: Path, scale: int) -> None:
    px_w = int(round(LOGICAL_W * scale))
    px_h = int(round(LOGICAL_H * scale))
    rep = AppKit.NSBitmapImageRep.alloc().initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel_(
        None,
        px_w,
        px_h,
        8,
        4,
        True,
        False,
        AppKit.NSCalibratedRGBColorSpace,
        0,
        0,
    )
    rep.setSize_((LOGICAL_W, LOGICAL_H))

    ns_ctx = AppKit.NSGraphicsContext.graphicsContextWithBitmapImageRep_(rep)
    AppKit.NSGraphicsContext.saveGraphicsState()
    AppKit.NSGraphicsContext.setCurrentContext_(ns_ctx)
    ctx = ns_ctx.CGContext()

    # 1. Deep midnight aurora base gradient (#16132b top-left -> #0f0e1d bottom-right)
    cs = Quartz.CGColorSpaceCreateDeviceRGB()
    base_colors = [
        Quartz.CGColorCreate(cs, [0.086, 0.075, 0.169, 1.0]),  # #16132b
        Quartz.CGColorCreate(cs, [0.071, 0.063, 0.145, 1.0]),
        Quartz.CGColorCreate(cs, [0.059, 0.055, 0.114, 1.0]),  # #0f0e1d
    ]
    base_grad = Quartz.CGGradientCreateWithColors(cs, base_colors, [0.0, 0.5, 1.0])
    Quartz.CGContextDrawLinearGradient(
        ctx,
        base_grad,
        Quartz.CGPointMake(0.0, LOGICAL_H),
        Quartz.CGPointMake(LOGICAL_W, 0.0),
        0,
    )

    # 2. Ambient aurora glows
    _draw_radial_glow(ctx, 130.0, LOGICAL_H - 60.0, 290.0, 0x6366F1, 0.22)   # soft indigo upper-left
    _draw_radial_glow(ctx, 540.0, 75.0, 270.0, 0x22D3EE, 0.16)              # soft cyan lower-right
    _draw_radial_glow(ctx, LOGICAL_W * 0.5, 220.0, 240.0, 0x8B5CF6, 0.11)    # faint violet center

    # 3. Top header typography
    _draw_centered_text("Klear", LOGICAL_W * 0.5, 48.0, 22.0, AppKit.NSFontWeightSemibold, _rgba(0xF8FAFC, 0.98), 0.3)
    _draw_centered_text(
        "Drag Klear into Applications to install",
        LOGICAL_W * 0.5,
        76.0,
        12.5,
        AppKit.NSFontWeightRegular,
        _rgba(0xCBD5E1, 0.88),
        0.1,
    )

    # 4. Drop-zone outlines centered around Finder anchors (175, 200) & (485, 200) -> Quartz y = 220
    _draw_drop_zone(175.0, LOGICAL_H - 200.0, size=156.0, radius=28.0)
    _draw_drop_zone(485.0, LOGICAL_H - 200.0, size=156.0, radius=28.0)

    # 5. Glowing directional arrow at center (x=330, y_top=200 -> y_quartz=220)
    _draw_arrow(ctx, LOGICAL_W * 0.5, LOGICAL_H - 200.0)

    # 6. Bottom subtle trust strip
    _draw_centered_text(
        "Zero permanent deletes  ·  Zero sudo  ·  Zero background daemons",
        LOGICAL_W * 0.5,
        378.0,
        11.0,
        AppKit.NSFontWeightMedium,
        _rgba(0x94A3B8, 0.85),
        0.15,
    )

    ns_ctx.flushGraphics()
    AppKit.NSGraphicsContext.restoreGraphicsState()

    png_data = rep.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {})
    out_path.parent.mkdir(parents=True, exist_ok=True)
    png_data.writeToFile_atomically_(str(out_path), True)


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    assets_dir = root / "assets"
    render_bg(assets_dir / "dmg_bg.png", 1)
    render_bg(assets_dir / "dmg_bg@2x.png", 2)
    print(f"Generated {assets_dir / 'dmg_bg.png'} and {assets_dir / 'dmg_bg@2x.png'}")


if __name__ == "__main__":
    main()
