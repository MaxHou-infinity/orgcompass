"""从首次启动界面操作内置示例，不写入或重置 localStorage。可直接对生产预览运行。"""
from __future__ import annotations

import io
import re
import unicodedata

import pymupdf
from openpyxl import Workbook, load_workbook
from playwright.sync_api import Page, expect, sync_playwright

from harness import BASE_URL


def button(root, name):
    return root.get_by_role("button", name=name, exact=True).first


def go(page, name):
    button(page.locator("header"), name).click()


def check_reports(page: Page, name: str):
    report = page.locator("[data-print-report]")
    expect(report).to_be_visible()
    headings = report.locator("h2").all_inner_texts()
    assert len(headings) >= 6, headings
    # 从渲染后的表格取末行，覆盖数据增多后的跨页截断。
    markers = headings + [report.locator("footer").inner_text()]
    for table in report.locator("table").all():
        row = table.locator("tbody tr").last
        if row.count():
            markers.append(row.locator("td").first.inner_text())
    page.evaluate("document.fonts.ready")
    def compact(value):
        return unicodedata.normalize("NFKC", re.sub(r"\s+", "", value))
    for background in (True, False):
        pdf = page.pdf(format="A4", print_background=background)
        with pymupdf.open(stream=pdf, filetype="pdf") as doc:
            text = compact("".join(sheet.get_text() for sheet in doc))
            assert len(doc) > 1, "长报告未分页"
            for marker in markers:
                assert compact(marker) in text, f"{name} 缺少 {marker!r}"
            for label in ("文件上传", "载入示例数据", "返回编辑", "清空当前场景", "额外的工作台文字"):
                assert label not in text, f"{name} 混入 {label}"
            print(f"✓ {name} A4 {len(doc)} 页，背景 {background}，标题、表格末行和页尾完整")


def check_actions(page):
    for section, actions in (("健康度", ["导出诊断报告"]), ("胜任度", ["发起批量评估", "维度配置"])):
        go(page, section)
        for width in (960, 1024, 1200, 1280, 1440):
            page.set_viewport_size({"width": width, "height": 640})
            for name in actions:
                action = button(page.locator("main"), name)
                expect(action).to_be_visible()
                assert action.evaluate("""e => {
                    const r = e.getBoundingClientRect()
                    return e.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))
                }"""), (name, width)
                action.click()
                dialog = page.get_by_role("dialog").last
                expect(dialog).to_be_visible()
                page.keyboard.press("Escape")
                expect(dialog).not_to_be_visible()
                if section == "健康度":
                    go(page, section)
    print("✓ 5 档宽度、15 次按钮命中和弹窗开关")
    page.set_viewport_size({"width": 1280, "height": 800})


def check_workbook(page):
    button(page, "真实满编").click()
    with page.expect_download() as download:
        button(page.locator("main"), "导出 Excel").click()
    workbook = load_workbook(io.BytesIO(download.value.path().read_bytes()), data_only=True)
    rows = list(workbook["岗位缺口清单"].values)
    totals = dict(list(workbook["汇总与口径"].values)[1:])
    assert len(rows) - 1 == totals["岗位数"] == 15
    for label in ("待补人数", "超额人数"):
        counts = [r[rows[0].index(label)] for r in rows[1:]]
        assert sum(counts) == totals[label + "合计"] == 0
        assert sum(1 for n in counts if n > 0) == totals["有" + label[:2] + "岗位数"] == 0
    costs = [r[rows[0].index("缺口成本(万元/月)")] or 0 for r in rows[1:]]
    assert sum(costs) == totals["已知缺口成本合计(万元/月)"] == 0
    print("✓ 筛选后 15 行 Excel 明细和汇总一致")


def check_reimport(page):
    # 两个全新工作簿会生成不同内部记录 ID，只有人员工号和部门路径应参与跨导入配对。
    for boss in ("A", "B"):
        book = Workbook()
        sheet = book.active
        sheet.append(["姓名", "工号", "职级", "岗位", "一级部门", "直接上级工号"])
        sheet.append(["甲管理", "A", "L4.1", "经理", "合成部", ""])
        sheet.append(["乙管理", "B", "L4.1", "经理", "合成部", ""])
        for employee in ("C", "D", "E"):
            sheet.append([employee + "员工", employee, "L1.1", "专员", "合成部", boss])
        data = io.BytesIO()
        book.save(data)
        page.locator("input[type=file]").first.set_input_files({
            "name": f"组织{boss}.xlsx",
            "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "buffer": data.getvalue(),
        })
        if boss == "B":
            button(page, "保留原场景并导入").click()
        expect(page.get_by_title("切换场景")).to_contain_text(f"组织{boss}")
    go(page, "场景对比")
    expect(page.get_by_text("换汇报线", exact=True)).to_have_count(3)
    expect(page.get_by_text("换部门", exact=True)).to_have_count(0)
    button(page, "管理层报告").click()
    with page.expect_download() as download:
        button(page, "导出差异表Excel").click()
    difference = load_workbook(io.BytesIO(download.value.path().read_bytes()), data_only=True)
    rows = list(difference["人员调动"].values)
    assert len(rows) == 4
    for row in rows[1:]:
        record = dict(zip(rows[0], row))
        assert record["类型"] == "换汇报线"
        assert (record["原直接上级"], record["新直接上级"]) == ("甲管理", "乙管理")
    page.get_by_role("dialog", name="管理层报告").get_by_text("C员工", exact=True).click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.locator("[data-emp-id]").filter(has_text="C员工").first).to_be_visible()
    print("✓ 跨工作簿仅更换上级，页面及管理层 Excel 均识别 3 条汇报变化，点击可定位")


def run() -> int:
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        ctx = browser.new_context(viewport={"width": 1280, "height": 800}, locale="zh-CN")
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(10000)
        page.goto(BASE_URL)
        button(page, "载入虚构示例").click()
        button(page, "使用此模板").click()
        button(page, "关闭隐私说明").click()
        expect(page.get_by_title("切换场景")).to_contain_text("互联网科技")
        check_actions(page)
        old = ctx.new_page()
        old.goto(BASE_URL)
        expect(old.get_by_title("切换场景")).to_contain_text("互联网科技")
        go(page, "岗位与编制")
        row = page.locator("[data-position-row]").filter(has_text="战略分析师").first
        expect(row.locator("input").first).to_have_value("1")
        row.locator("input").first.fill("7")
        expect(old.get_by_role("alert")).to_contain_text("其他窗口")
        button(old, "放大").click()
        old.wait_for_timeout(950)  # 覆盖旧版的 800 ms 延后写入
        old.reload()
        go(old, "岗位与编制")
        expect(old.locator("[data-position-row] input").first).to_have_value("7")
        old.close()
        print("✓ 两窗口编辑、旧页缩放、重开保留最新编制")
        check_workbook(page)
        go(page, "搜索")
        page.get_by_placeholder(re.compile("按姓名")).fill("部")
        page.keyboard.press("Enter")
        expect(page.get_by_role("dialog")).not_to_be_visible()
        expect(page.locator("[data-dept-id]").first).to_be_visible()
        go(page, "健康度")
        button(page.locator("main"), "场景对比").click()
        button(page, "复制当前方案").click()
        expect(page.get_by_title("切换场景")).to_contain_text("副本")
        go(page, "岗位与编制")
        button(row, "编辑").click()
        page.get_by_label("编辑岗位名称").fill("不要保存到其他场景")
        page.get_by_title("切换场景").click()
        button(page, "切换到场景「互联网科技」").click()
        expect(page.get_by_label("编辑岗位名称")).to_have_count(0)
        page.reload()
        expect(page.get_by_title("切换场景")).not_to_contain_text("副本")
        go(page, "岗位与编制")
        expect(row).to_be_visible()
        print("✓ 搜索回到画布、健康度复制、场景切换后丢弃未提交草稿")
        # 只向底层工作台加探针，确保它不会进入报告的文本层。
        page.locator("header").first.evaluate("e => e.append('额外的工作台文字')")
        go(page, "健康度")
        button(page, "导出诊断报告").click()
        check_reports(page, "诊断报告")
        button(page, "返回编辑").click()
        go(page, "场景对比")
        button(page, "管理层报告").click()
        check_reports(page, "管理层报告")
        fresh = browser.new_page(locale="zh-CN")
        fresh.on("pageerror", lambda error: errors.append(str(error)))
        fresh.goto(BASE_URL)
        button(fresh, "稍后再说").click()
        check_reimport(fresh)
        assert not errors, errors
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(run())
