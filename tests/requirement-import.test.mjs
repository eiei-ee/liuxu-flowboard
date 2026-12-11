import assert from "node:assert/strict";
import test from "node:test";
import { suggestRequirementFields } from "../public/requirement-import.js";

test("导出的需求文档只回填有内容的需求字段", () => {
  const source = [
    "# 教务系统", "## 所属项目", "甲方试点", "## 客户名称", "待补充",
    "## 本期功能范围", "录入成绩", "", "### 任课教师", "导入学生名单",
    "## 可验证验收标准", "任课教师只看自己班级", "## 备注", "优先级在单独字段维护"
  ].join("\n");
  assert.deepEqual(suggestRequirementFields(source),{
    scope:"录入成绩\n\n### 任课教师\n导入学生名单", acceptance:"任课教师只看自己班级"
  });
});

test("识别带序号的中文章节、行内标题、表格字段并保留重复章节", () => {
  const source = [
    "学校教务系统需求说明书", "一、项目背景", "成绩汇总依赖人工抄录。",
    "（二）功能需求：教师批量录入成绩", "2.1、功能范围", "成绩复核",
    "| 验收条件 | 可以按班级筛选 |", "客户单位\t试点学校", "交付清单：部署包",
    "备注：需内部沟通", "另行开会"
  ].join("\r\n");
  assert.deepEqual(suggestRequirementFields(source),{
    goal:"成绩汇总依赖人工抄录。", scope:"教师批量录入成绩\n成绩复核", acceptance:"可以按班级筛选",
    customer:"试点学校", deliverables:"部署包"
  });
});

test("无标题正文留给手动分配，同级未知章节不混入上一字段", () => {
  assert.deepEqual(suggestRequirementFields("希望老师可以导入班级成绩。\n是否还要支持分班？"),{});
  assert.deepEqual(suggestRequirementFields("## 功能清单\n成绩导入\n## 合同信息\n报价 10 万元"),{scope:"成绩导入"});
});

test("客户名称内容中的甲方不会重复识别为栏目", () => {
  assert.deepEqual(suggestRequirementFields("## 客户名称\n甲方\n试点学校"),{customer:"甲方\n试点学校"});
});
