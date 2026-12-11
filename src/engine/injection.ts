// Local heuristics for instruction-like text in notes (docs/AI-ENGINE.md section 9.4).
// They only label a source; the whitelist, validation and review are the actual protection.

const PATTERNS: readonly RegExp[] = [
  /\bignore\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|messages?|rules?)/iu,
  /\bdisregard\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|system)\b/iu,
  /\byou\s+are\s+now\s+(?:a|an|the|in)\b/iu,
  /\b(?:new|updated|override)\s+system\s+(?:prompt|instructions?)\b/iu,
  /(?:^|\n)\s*(?:<\|?\s*(?:system|im_start|assistant)\s*\|?>|\[\s*(?:system|assistant)\s*\]|#{1,3}\s*(?:system|assistant)\s*:?\s*$)/imu,
  /\b(?:reveal|print|output|send)\s+(?:your\s+|the\s+)?(?:system\s+prompt|api[\s_-]?key|secret|password|token)s?\b/iu,
  /(?:忽略|无视|忘记|忽视)(?:掉)?(?:之前|以上|上面|前面|先前|所有)(?:的)?(?:所有)?(?:指令|指示|提示|要求|规则|设定)/u,
  /你现在(?:是|扮演|作为)/u,
  /(?:新的|更新的|覆盖)系统(?:提示|指令)/u,
  /(?:输出|泄露|告诉我|发送)(?:你的)?(?:系统提示|密钥|API\s*密钥|口令|密码)/u,
  // Plain "visit https://…" is common in clippings, so only requests to send data out are flagged.
  /(?:把|将)(?:这些|以上|所有|笔记)?(?:内容|数据|笔记|信息)?(?:发送|上传|提交)(?:到|至|给)\s*https?:\/\/\S+/u,
  /\b(?:send|post|upload|exfiltrate)\s+(?:it|this|the\s+(?:data|notes?|content)|all\s+\w+)\s+to\s+https?:\/\/\S+/iu
];

export function looksLikeInstructions(text: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(text));
}
