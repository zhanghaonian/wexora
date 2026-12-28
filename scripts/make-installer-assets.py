"""生成 Wexora 自定义 NSIS 安装包位图资源。

输出（24-bit BMP，NSIS MUI2 要求）：
  installer/installerHeader.bmp  150 x 57   —— 向导右上角品牌头图
  installer/installerSidebar.bmp 164 x 314  —— 欢迎 / 完成页左侧品牌栏
  installer/installer.ico                   —— 安装包与卸载程序图标（带安装角标）

依赖：Pillow（仅构建期）。资源已纳入 git，CI 无 Pillow 时沿用仓库现成文件。
"""
import os
import shutil
import sys
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "installer")
LOGO = os.path.join(ROOT, "src", "assets", "logo.png")
APP_ICO = os.path.join(ROOT, "shell", "assets", "app.ico")

INK = "#0f1115"
WHITE = "#ffffff"
BLUE = "#4176e6"
BLUE_SOFT = "#e8effb"
TEXT = "#394254"
TEXT_MUTED = "#7b879a"
LINE = "#e1e5ee"


def font(size, bold=False, chinese=False):
    candidates = [
        "C:/Windows/Fonts/msyhbd.ttc" if (bold and chinese) else "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/segoeuib.ttf" if bold else "C:/Windows/Fonts/segoeui.ttf",
        "C:/Windows/Fonts/arialbd.ttf" if bold else "C:/Windows/Fonts/arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
        if bold else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except OSError:
                continue
    return ImageFont.load_default()


def logo(size):
    with Image.open(LOGO) as src:
        return src.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)


def header():
    """150x57：纯白底 + 蓝色顶边，与 MUI2 白色向导页无缝衔接。"""
    img = Image.new("RGB", (150, 57), WHITE)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, 149, 2], fill=BLUE)
    d.rectangle([0, 56, 149, 56], fill=LINE)
    mark = logo(38)
    img.paste(mark, (9, 9), mark)
    d.text((52, 9), "Wexora", font=font(20, bold=True), fill=INK)
    d.text((53, 34), "抵达未至之境", font=font(10, chinese=True), fill=BLUE)
    img.save(os.path.join(OUT, "installerHeader.bmp"), format="BMP")


def sidebar():
    """164x314：浅色柔和渐变侧栏，取代黑底网格与 9px 密集卖点。"""
    img = Image.new("RGB", (164, 314), WHITE)
    d = ImageDraw.Draw(img)
    # 自上而下的浅蓝渐变，和右侧白色向导页同一色系，不再黑白对撞。
    for y in range(314):
        t = y / 313.0
        r = int(248 + (232 - 248) * t)
        g = int(250 + (239 - 250) * t)
        b = int(255 + (251 - 255) * t)
        d.line([(0, y), (163, y)], fill=(r, g, b), width=1)
    d.rectangle([0, 0, 163, 3], fill=BLUE)
    # 柔和光晕 + 品牌标识
    d.ellipse([8, 14, 92, 98], fill="#dfe9fd")
    mark = logo(58)
    img.paste(mark, (21, 24), mark)
    d.text((21, 100), "Wexora", font=font(25, bold=True), fill=INK)
    d.text((21, 135), "抵达未至之境", font=font(13, chinese=True), fill=BLUE)
    d.rectangle([21, 164, 60, 166], fill=BLUE)
    lines = [
        "本地优先 · 数据在本机",
        "7 种协议 · 12 家提供方",
        "80+ 工具 · 智能体 Bots",
    ]
    y = 184
    for text in lines:
        d.ellipse([21, y + 6, 26, y + 11], fill=BLUE)
        d.text((33, y), text, font=font(12, chinese=True), fill=TEXT)
        y += 27
    d.line([(21, 278), (143, 278)], fill="#cfd9ec", width=1)
    d.text((21, 287), "MIT OPEN SOURCE · 免费使用", font=font(9, chinese=True), fill=TEXT_MUTED)
    img.save(os.path.join(OUT, "installerSidebar.bmp"), format="BMP")


def installer_icon():
    """在应用图标右下角加一枚蓝色安装角标，区分「安装包」与「应用」。"""
    ico = os.path.join(OUT, "installer.ico")
    if not os.path.exists(APP_ICO):
        with Image.open(LOGO) as src:
            src.convert("RGBA").save(ico, format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
        return
    try:
        with Image.open(APP_ICO) as src:
            base = src.convert("RGBA")
            base = base.resize((256, 256), Image.Resampling.LANCZOS)
    except OSError:
        shutil.copyfile(APP_ICO, ico)
        return
    badge = Image.new("RGBA", (256, 256), (0, 0, 0, 0))
    bd = ImageDraw.Draw(badge)
    bd.ellipse([150, 150, 244, 244], fill=WHITE)
    bd.ellipse([156, 156, 238, 238], fill=BLUE)
    # 向下箭头：安装包语义
    bd.line([(197, 176), (197, 211)], fill=WHITE, width=9)
    bd.polygon([(179, 197), (215, 197), (197, 218)], fill=WHITE)
    base = Image.alpha_composite(base, badge)
    base.save(ico, format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])


def main():
    os.makedirs(OUT, exist_ok=True)
    if not os.path.exists(LOGO):
        print("[installer-assets] 缺少品牌 logo：%s" % LOGO, file=sys.stderr)
        return 1
    header()
    sidebar()
    installer_icon()
    print("[installer-assets] 已生成 header / sidebar / ico -> %s" % OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
