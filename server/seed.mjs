export const stages = [
  ['intake', '客户需求', 10],
  ['backlog', '待开发', 20], ['dev', '开发中', 4],
  ['test', '待客户验收', 3], ['done', '已交付', 100],
];

// All dates are relative to the first launch. These examples are written only once.
export function demoCards(now, timeZone) {
  const day = 86_400_000;
  const at = offset => new Date(now + offset * day).toISOString();
  // Treat due dates as calendar days in the first viewer's zone. A local day
  // may last 23 or 25 hours, so add offsets to the calendar date itself.
  const dateOptions = {year:'numeric', month:'2-digit', day:'2-digit'};
  let calendar;
  try {
    calendar = new Intl.DateTimeFormat('en-US', {...dateOptions, timeZone:timeZone || undefined});
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    calendar = new Intl.DateTimeFormat('en-US', dateOptions);
  }
  const parts = Object.fromEntries(calendar.formatToParts(now).map(part => [part.type, part.value]));
  const today = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  const dueDate = offset => new Date(today + offset * day).toISOString().slice(0, 10);
  const examples = [
    {
      title: '青禾门店 · 导出商品库存表', description: '客户已确认表头和示例文件。需要按门店导出货号、品名和可售数量。',
      requirementDoc: {
        customer: '青禾门店（示例客户）',
        goal: '店长每天关店前要核对本店库存，现在需要逐行抄写，希望筛选门店后一次下载。',
        scope: 'F1 店长可从库存页面导出所选门店的 CSV 文件。\nF2 表头按货号、品名、可售数量排列，保留零库存商品。',
        exclusions: '本期覆盖单店手动导出。跨店汇总、定时邮件和导入库存留待后续确认。',
        deliverables: '库存导出按钮、CSV 样例文件、一页使用说明。',
        acceptance: 'F1 在一店建两条库存，在二店建一条。选择一店导出，文件只出现一店的两条记录。\nF2 将一店两条记录的可售数量设为 7 和 0。打开导出文件，确认三列表头顺序正确，数量分别为 7 和 0。',
      },
      stage: 'backlog', kind: '需求', owner: '', priority: 'P2', dueIn: 8, createdAgo: 1,
    },
    {
      title: '怀远书店 · 调整到货短信模板', description: '按客户提供的定稿替换通知内容，并保留书名、门店电话和取货日期。',
      stage: 'backlog', kind: '任务', owner: '', priority: 'P3', dueIn: 7, createdAgo: 2,
    },
    {
      title: '南星物管 · 增加维修工单派单权限', description: '客户已确认角色清单。楼栋管理员只能派发本楼栋的工单，主管可跨楼栋调度。',
      stage: 'backlog', kind: '故事', owner: '陈川', priority: 'P1', dueIn: 5, createdAgo: 3, ready: true,
    },
    {
      title: '晴浦贸易 · 按月导出对账单', description: '使用客户财务提供的样表，按收款月份汇总订单金额、退款及未收余额。',
      stage: 'intake', kind: '需求', owner: '林予', priority: 'P2', dueIn: 6, createdAgo: 4,
    },
    {
      title: '远洲仓储 · 修复扫码入库白屏', description: '客户的手持终端在会话过期后扫码偶发白屏，需要用相同型号验证修复。',
      stage: 'dev', kind: 'Bug', owner: '周宁', priority: 'P0', dueIn: 0, createdAgo: 3, startedAgo: 1.5,
      blocked: '等待客户提供备用手持终端和测试账号',
    },
    {
      title: '青禾门店 · 开发缺货商品提醒', description: '库存低于门店约定阈值时发送补货提醒，同一商品一天内只发送一次。',
      stage: 'dev', kind: '故事', owner: '许言', priority: 'P1', dueIn: 3, createdAgo: 5, startedAgo: 2,
    },
    {
      title: '晴浦贸易 · 核对采购单分页', description: '按客户回传的样例检查空列表、末页删除以及导出页码，附上回归记录。',
      stage: 'dev', kind: '任务', owner: '叶青', priority: 'P2', dueIn: 2, createdAgo: 5, startedAgo: 3,
    },
    {
      title: '南星物管 · 验收只读访客权限', description: '验收环境已交给客户。请用只读账号打开共享链接，核对能浏览详情且不能保存修改。',
      stage: 'test', kind: 'Bug', owner: '陈川', priority: 'P1', dueIn: 1, createdAgo: 6, startedAgo: 4,
    },
    {
      title: '怀远书店 · 验收会员积分账单', description: '已提供测试账单，请客户按约定样例核对积分获取、抵扣和退款后的余额。',
      stage: 'test', kind: '需求', owner: '林予', priority: 'P1', dueIn: 1, createdAgo: 7, startedAgo: 4,
    },
    {
      title: '远洲仓储 · 交付盘点差异报表', description: '客户已核对试点仓数据并确认收货，最终报表与使用说明一并交付。',
      stage: 'done', kind: '故事', owner: '许言', priority: 'P2', dueIn: -2, createdAgo: 9, startedAgo: 6, releasedAgo: 2,
    },
    {
      title: '青禾门店 · 交付收银通知修复', description: '客户已确认重复回调只触发一次通知，已收到修复版本和复测记录。',
      stage: 'done', kind: 'Bug', owner: '周宁', priority: 'P1', dueIn: -4, createdAgo: 10, startedAgo: 7, releasedAgo: 4,
    },
  ];
  return examples.map(card => ({
    title: card.title, description: card.description, kind: card.kind, owner: card.owner,
    requirementDoc: card.requirementDoc,
    priority: card.priority, due: dueDate(card.dueIn), blocked: card.blocked || '',
    ready: card.ready ? 1 : 0, stage: card.stage, created: at(-card.createdAgo),
    updated: at(-(card.releasedAgo ?? 0)), started: card.startedAgo ? at(-card.startedAgo) : null,
  }));
}
