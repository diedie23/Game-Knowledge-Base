from pathlib import Path

try:
    import openpyxl
except ImportError:
    import subprocess
    import sys
    subprocess.check_call([sys.executable, "-m", "pip", "install", "--quiet", "openpyxl>=3.1.0"])
    import openpyxl

from openpyxl import Workbook
from openpyxl.formatting.rule import ColorScaleRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.datavalidation import DataValidation


def xl_color(css_hex: str) -> str:
    value = css_hex.removeprefix("#").upper()
    if len(value) != 6:
        raise ValueError(f"Expected #RRGGBB, got: {css_hex}")
    return "FF" + value


OUTPUT = Path("H:/游戏项目知识库/供应商视觉评分表.xlsx")
TITLE = "供应商视觉评分表"
VENDORS = ["全速", "萌动", "巨游", "龙世纪", "两万里", "米芽", "串翼"]
DIMENSIONS = ["排版能力/图形设计", "美术创意", "细化能力", "On-time Delivery", "Communication"]
INPUT_START = 5
REVIEWER_SLOTS = 20
INPUT_END = INPUT_START + len(VENDORS) * REVIEWER_SLOTS - 1
SUMMARY_START = 5
SUMMARY_END = SUMMARY_START + len(VENDORS) - 1
SUMMARY_TOTAL = SUMMARY_END + 1

XL_PRIMARY = xl_color("#4472C4")
XL_PRIMARY_DARK = xl_color("#2F5597")
XL_INPUT = xl_color("#FFF2CC")
XL_CALC = xl_color("#F2F2F2")
XL_BORDER = xl_color("#BFBFBF")
XL_TEXT = xl_color("#1A1A1A")
XL_WHITE = xl_color("#FFFFFF")
XL_LOW = xl_color("#F4CCCC")
XL_MID = xl_color("#FFF2CC")
XL_HIGH = xl_color("#D9EAD3")

thin_side = Side(style="thin", color=XL_BORDER)
medium_side = Side(style="medium", color=XL_PRIMARY_DARK)
thin_border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)
summary_border = Border(top=medium_side, bottom=thin_side)

wb = Workbook()
wb.properties.title = TITLE
try:
    wb.calculation.fullCalcOnLoad = True
    wb.calculation.forceFullCalc = True
except AttributeError:
    pass

ws_summary = wb.active
ws_summary.title = "汇总"
ws_input = wb.create_sheet("评分录入")
ws_info = wb.create_sheet("说明")

# 汇总 sheet: 标题、汇总表和自动计算
ws_summary.sheet_view.showGridLines = False
ws_summary.merge_cells("A1:H1")
ws_summary["A1"] = TITLE
ws_summary["A1"].font = Font(name="Microsoft YaHei", size=16, bold=True, color=XL_WHITE)
ws_summary["A1"].fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
ws_summary["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws_summary.row_dimensions[1].height = 28

ws_summary.merge_cells("A2:H2")
ws_summary["A2"] = "平均分按“评分录入”中已填写的分数自动计算；空白不计入。评分范围：1-10 分。"
ws_summary["A2"].font = Font(name="Microsoft YaHei", size=10, italic=True, color=XL_TEXT)
ws_summary["A2"].fill = PatternFill("solid", fgColor=XL_CALC)
ws_summary["A2"].alignment = Alignment(horizontal="left", vertical="center")
ws_summary.row_dimensions[2].height = 22

summary_headers = ["供应商", *DIMENSIONS, "综合平均分", "已填评分项数"]
for col_idx, header in enumerate(summary_headers, start=1):
    cell = ws_summary.cell(row=4, column=col_idx, value=header)
    cell.font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
    cell.fill = PatternFill("solid", fgColor=XL_PRIMARY)
    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    cell.border = thin_border
ws_summary.row_dimensions[4].height = 32

for idx, vendor in enumerate(VENDORS, start=SUMMARY_START):
    ws_summary.cell(idx, 1, vendor)
    ws_summary.cell(idx, 1).font = Font(name="Microsoft YaHei", bold=True, color=XL_TEXT)
    ws_summary.cell(idx, 1).alignment = Alignment(horizontal="left", vertical="center")
    ws_summary.cell(idx, 1).border = thin_border
    for col in range(2, 7):
        input_col_letter = chr(66 + col)  # C:G on 评分录入
        formula = (
            f'=IFERROR(AVERAGEIF(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},'
            f'$A{idx},\'评分录入\'!${input_col_letter}${INPUT_START}:${input_col_letter}${INPUT_END}),"")'
        )
        cell = ws_summary.cell(idx, col, formula)
        cell.number_format = "0.00"
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.fill = PatternFill("solid", fgColor=XL_CALC)
        cell.border = thin_border
    ws_summary.cell(idx, 7, f'=IF(COUNT(B{idx}:F{idx})=0,"",AVERAGE(B{idx}:F{idx}))')
    ws_summary.cell(idx, 7).number_format = "0.00"
    ws_summary.cell(idx, 7).font = Font(name="Microsoft YaHei", bold=True, color=XL_PRIMARY_DARK)
    ws_summary.cell(idx, 7).fill = PatternFill("solid", fgColor=XL_CALC)
    ws_summary.cell(idx, 7).alignment = Alignment(horizontal="center", vertical="center")
    ws_summary.cell(idx, 7).border = thin_border
    count_formula = (
        f'=COUNTIFS(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},$A{idx},\'评分录入\'!$C${INPUT_START}:$C${INPUT_END},">=1")+'
        f'COUNTIFS(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},$A{idx},\'评分录入\'!$D${INPUT_START}:$D${INPUT_END},">=1")+'
        f'COUNTIFS(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},$A{idx},\'评分录入\'!$E${INPUT_START}:$E${INPUT_END},">=1")+'
        f'COUNTIFS(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},$A{idx},\'评分录入\'!$F${INPUT_START}:$F${INPUT_END},">=1")+'
        f'COUNTIFS(\'评分录入\'!$B${INPUT_START}:$B${INPUT_END},$A{idx},\'评分录入\'!$G${INPUT_START}:$G${INPUT_END},">=1")'
    )
    ws_summary.cell(idx, 8, count_formula)
    ws_summary.cell(idx, 8).number_format = "0"
    ws_summary.cell(idx, 8).alignment = Alignment(horizontal="center", vertical="center")
    ws_summary.cell(idx, 8).border = thin_border

ws_summary.cell(SUMMARY_TOTAL, 1, "整体平均")
ws_summary.cell(SUMMARY_TOTAL, 1).font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
ws_summary.cell(SUMMARY_TOTAL, 1).fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
ws_summary.cell(SUMMARY_TOTAL, 1).alignment = Alignment(horizontal="center", vertical="center")
ws_summary.cell(SUMMARY_TOTAL, 1).border = summary_border
for col in range(2, 7):
    col_letter = chr(64 + col)
    cell = ws_summary.cell(SUMMARY_TOTAL, col, f'=IFERROR(AVERAGE({col_letter}{SUMMARY_START}:{col_letter}{SUMMARY_END}),"")')
    cell.number_format = "0.00"
    cell.font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
    cell.fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
    cell.alignment = Alignment(horizontal="center", vertical="center")
    cell.border = summary_border
cell = ws_summary.cell(SUMMARY_TOTAL, 7, f'=IFERROR(AVERAGE(G{SUMMARY_START}:G{SUMMARY_END}),"")')
cell.number_format = "0.00"
cell.font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
cell.fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
cell.alignment = Alignment(horizontal="center", vertical="center")
cell.border = summary_border
cell = ws_summary.cell(SUMMARY_TOTAL, 8, f"=SUM(H{SUMMARY_START}:H{SUMMARY_END})")
cell.number_format = "0"
cell.font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
cell.fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
cell.alignment = Alignment(horizontal="center", vertical="center")
cell.border = summary_border

ws_summary.freeze_panes = "B5"
ws_summary.auto_filter.ref = f"A4:H{SUMMARY_END}"
for col, width in {"A": 14, "B": 20, "C": 13, "D": 13, "E": 18, "F": 16, "G": 14, "H": 14}.items():
    ws_summary.column_dimensions[col].width = width
for row in range(SUMMARY_START, SUMMARY_TOTAL + 1):
    ws_summary.row_dimensions[row].height = 22
ws_summary.conditional_formatting.add(
    f"B{SUMMARY_START}:G{SUMMARY_END}",
    ColorScaleRule(start_type="min", start_color=XL_LOW[2:], mid_type="percentile", mid_value=50, mid_color=XL_MID[2:], end_type="max", end_color=XL_HIGH[2:]),
)

# 评分录入 sheet: 预留 20 位评分人，每人 7 个供应商评分行
ws_input.sheet_view.showGridLines = False
ws_input.merge_cells("A1:H1")
ws_input["A1"] = "评分录入（每位视觉同学占 7 行）"
ws_input["A1"].font = Font(name="Microsoft YaHei", size=16, bold=True, color=XL_WHITE)
ws_input["A1"].fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
ws_input["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws_input.row_dimensions[1].height = 28
ws_input.merge_cells("A2:H2")
ws_input["A2"] = "填写 A 列评分人姓名及 C:G 列 1-10 分；H 列为本次评分平均分。可复制最后一组 7 行扩展评分人。"
ws_input["A2"].font = Font(name="Microsoft YaHei", size=10, italic=True, color=XL_TEXT)
ws_input["A2"].fill = PatternFill("solid", fgColor=XL_CALC)
ws_input["A2"].alignment = Alignment(horizontal="left", vertical="center")
ws_input.row_dimensions[2].height = 22

input_headers = ["视觉同学", "供应商", *DIMENSIONS, "本次平均分"]
for col_idx, header in enumerate(input_headers, start=1):
    cell = ws_input.cell(row=4, column=col_idx, value=header)
    cell.font = Font(name="Microsoft YaHei", bold=True, color=XL_WHITE)
    cell.fill = PatternFill("solid", fgColor=XL_PRIMARY)
    cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    cell.border = thin_border
ws_input.row_dimensions[4].height = 32

for row in range(INPUT_START, INPUT_END + 1):
    vendor = VENDORS[(row - INPUT_START) % len(VENDORS)]
    ws_input.cell(row, 1).fill = PatternFill("solid", fgColor=XL_INPUT)
    ws_input.cell(row, 1).border = thin_border
    ws_input.cell(row, 1).alignment = Alignment(horizontal="left", vertical="center")
    ws_input.cell(row, 2, vendor)
    ws_input.cell(row, 2).font = Font(name="Microsoft YaHei", color=XL_TEXT)
    ws_input.cell(row, 2).border = thin_border
    ws_input.cell(row, 2).alignment = Alignment(horizontal="left", vertical="center")
    for col in range(3, 8):
        cell = ws_input.cell(row, col)
        cell.fill = PatternFill("solid", fgColor=XL_INPUT)
        cell.border = thin_border
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.number_format = "0"
    cell = ws_input.cell(row, 8, f'=IF(COUNT(C{row}:G{row})=0,"",AVERAGE(C{row}:G{row}))')
    cell.number_format = "0.00"
    cell.fill = PatternFill("solid", fgColor=XL_CALC)
    cell.border = thin_border
    cell.alignment = Alignment(horizontal="center", vertical="center")

score_validation = DataValidation(type="whole", operator="between", formula1="1", formula2="10", allow_blank=True)
score_validation.error = "请输入 1 到 10 之间的整数分数。"
score_validation.errorTitle = "分数范围错误"
score_validation.prompt = "请输入 1-10 分，留空表示暂未评分。"
score_validation.promptTitle = "评分提示"
ws_input.add_data_validation(score_validation)
score_validation.add(f"C{INPUT_START}:G{INPUT_END}")

ws_input.freeze_panes = "C5"
ws_input.auto_filter.ref = f"A4:H{INPUT_END}"
for col, width in {"A": 14, "B": 14, "C": 20, "D": 13, "E": 13, "F": 18, "G": 16, "H": 13}.items():
    ws_input.column_dimensions[col].width = width
for row in range(INPUT_START, INPUT_END + 1):
    ws_input.row_dimensions[row].height = 21
ws_input.conditional_formatting.add(
    f"C{INPUT_START}:G{INPUT_END}",
    ColorScaleRule(start_type="num", start_value=1, start_color=XL_LOW[2:], mid_type="num", mid_value=5, mid_color=XL_MID[2:], end_type="num", end_value=10, end_color=XL_HIGH[2:]),
)

# 说明 sheet
ws_info.sheet_view.showGridLines = False
ws_info.merge_cells("A1:D1")
ws_info["A1"] = "使用说明"
ws_info["A1"].font = Font(name="Microsoft YaHei", size=16, bold=True, color=XL_WHITE)
ws_info["A1"].fill = PatternFill("solid", fgColor=XL_PRIMARY_DARK)
ws_info["A1"].alignment = Alignment(horizontal="center", vertical="center")
ws_info.row_dimensions[1].height = 28
info_rows = [
    (3, "使用步骤", "1. 在“评分录入”中填写视觉同学姓名。\n2. 每位视觉同学对 7 家供应商分别填写 5 个维度的 1-10 分。\n3. 查看“汇总”页，自动得到每家供应商各维度平均分和综合平均分。"),
    (4, "评分维度", "排版能力/图形设计、美术创意、细化能力、On-time Delivery、Communication。"),
    (5, "平均分规则", "仅统计已填写的分数，空白单元格不计入。综合平均分为该供应商各维度平均分的平均值。"),
    (6, "扩展录入", "模板预留 20 位视觉同学（共 140 行）。如需更多评分人，可复制“评分录入”最后 7 行，并将新增行纳入“汇总”公式范围。"),
    (7, "颜色提示", "黄色区域为手工输入区，灰色区域为自动计算区；分数越高，颜色越偏绿色。"),
]
for row, label, content in info_rows:
    ws_info.cell(row, 1, label)
    ws_info.cell(row, 1).font = Font(name="Microsoft YaHei", bold=True, color=XL_PRIMARY_DARK)
    ws_info.cell(row, 1).fill = PatternFill("solid", fgColor=XL_CALC)
    ws_info.cell(row, 1).alignment = Alignment(horizontal="left", vertical="top", wrap_text=True)
    ws_info.cell(row, 1).border = thin_border
    ws_info.merge_cells(start_row=row, start_column=2, end_row=row, end_column=4)
    ws_info.cell(row, 2, content)
    ws_info.cell(row, 2).alignment = Alignment(horizontal="left", vertical="top", wrap_text=True)
    ws_info.cell(row, 2).border = thin_border
    for col in range(2, 5):
        ws_info.cell(row, col).border = thin_border
    ws_info.row_dimensions[row].height = 58 if row in (3, 6) else 38
ws_info.column_dimensions["A"].width = 16
ws_info.column_dimensions["B"].width = 26
ws_info.column_dimensions["C"].width = 26
ws_info.column_dimensions["D"].width = 26

for ws in (ws_summary, ws_input, ws_info):
    for row in ws.iter_rows():
        for cell in row:
            if cell.value is not None and cell.font.name is None:
                cell.font = Font(name="Microsoft YaHei", color=XL_TEXT)

wb.save(OUTPUT)
print(f"created: {OUTPUT}")
