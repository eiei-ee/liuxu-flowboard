export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireVersion(version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new ApiError(400, '缺少有效的版本号，请刷新后重试。');
}

export const receiptPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

const requirementSections = {
  customer: ['客户名称', 120], goal: ['使用场景与目标', 2000], scope: ['本期功能范围', 4000],
  exclusions: ['不含或后续内容', 2000], deliverables: ['交付物', 3000], acceptance: ['验收标准', 4000],
};
export const emptyRequirement = Object.fromEntries(Object.keys(requirementSections).map(key => [key, '']));

export function normalizeRequirement(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(requirementSections, key))) {
    throw new ApiError(400, '请使用约定的需求文档字段提交对象。');
  }
  const doc = { ...emptyRequirement };
  for (const [key, value] of Object.entries(input)) {
    const [label, limit] = requirementSections[key];
    if (typeof value !== 'string' || value.length > limit) {
      throw new ApiError(400, `${label}须为不超过 ${limit} 字的文本。`);
    }
    doc[key] = value.trim();
  }
  return doc;
}

export async function creationFingerprint(canonical) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
