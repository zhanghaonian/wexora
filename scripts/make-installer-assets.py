"""生成 Wexora 自定义 NSIS 安装包位图资源。

输出（24-bit BMP，NSIS MUI2 要求）：
  installer/installerHeader.bmp  150 x 57   —— 向导右上角品牌头图
  installer/installerSidebar.bmp 164 x 314  —— 欢迎 / 完成页左侧品牌栏
  installer/installer.ico                   —— 安装包与卸载程序图标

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
MUTED = "#a1a7b3"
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
    img = Image.new("RGB", (150, 57), WHITE)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 56, 149, 56], fill=LINE)
    d.rectangle([0, 0, 149, 2], fill=BLUE)
    mark = logo(38)
    img.paste(mark, (8, 9), mark)
    d.text((52, 9), "Wexora", font=font(20, bold=True), fill=INK)
    d.text((53, 34), "问 境", font=font(10, chinese=True), fill="#61666b")
    img.save(os.path.join(OUT, "installerHeader.bmp"), format="BMP")


def sidebar():
    img = Image.new("RGB", (164, 314), INK)
    d = ImageDraw.Draw(img)
    # 细网格，呼应官网 Hero 的建筑感
    for x in range(0, 164, 28):
        d.line([(x, 0), (x, 314)], fill="#1b1e26", width=1)
    for y in range(0, 314, 28):
        d.line([(0, y), (164, y)], fill="#1b1e26", width=1)
    d.rectangle([0, 0, 163, 3], fill=BLUE)
    mark = logo(56)
    img.paste(mark, (20, 26), mark)
    d.text((20, 96), "Wexora", font=font(24, bold=True), fill=WHITE)
    d.text((20, 130), "抵达未至之境", font=font(13, chinese=True), fill="#e4e7ee")
    d.rectangle([20, 158, 62, 160], fill=BLUE)
    lines = [
        "本地优先 · 数据留在本机",
        "7 种协议 · 12 家提供方",
        "80+ 工具 · 有身份的 Bots",
        "三档权限 · 沙箱与审计链",
    ]
    y = 176
    for text in lines:
        d.ellipse([20, y + 5, 24, y + 9], fill=BLUE)
        d.text((31, y), text, font=font(9, chinese=True), fill=MUTED)
        y += 24
    d.rectangle([20, 280, 144, 281], fill="#2c313d")
    d.text((20, 288), "MIT OPEN SOURCE", font=font(8, bold=True), fill="#707784")
    img.save(os.path.join(OUT, "installerSidebar.bmp"), format="BMP")


def main():
    os.makedirs(OUT, exist_ok=True)
    if not os.path.exists(LOGO):
        print("[installer-assets] 缺少品牌 logo：%s" % LOGO, file=sys.stderr)
        return 1
    header()
    sidebar()
    ico = os.path.join(OUT, "installer.ico")
    if os.path.exists(APP_ICO):
        shutil.copyfile(APP_ICO, ico)
    else:
        with Image.open(LOGO) as src:
            src.convert("RGBA").save(ico, format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("[installer-assets] 已生成 header / sidebar / ico -> %s" % OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
