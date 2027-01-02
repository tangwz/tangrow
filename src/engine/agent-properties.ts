// Source for both the exported agent contract and the generated table in ZETTELKASTEN §6.2.
import type { JsonSchema } from './providers/types';

/** Stable vault-relative entry point for the guide and installed skills. */
export const AGENT_CONTRACT_PATH = 'tangrow-agent-contract.json';

interface LocalizedText { 'zh-CN': string; en: string }
interface AgentProperty {
  value: JsonSchema;
  meaning: LocalizedText;
  compatibility: LocalizedText;
}

const text = { type: 'string' };
const dateTime = { type: 'string', format: 'date-time' };
const link = { type: 'string', description: 'One vault note link in Markdown or wikilink syntax.' };
const links = { type: 'array', items: link };
const flag = { type: 'boolean' };
const values = (...choices: string[]): JsonSchema => ({ type: 'string', enum: choices });

function property(value: JsonSchema, zh: string, en: string, zhCompatibility: string, enCompatibility: string): AgentProperty {
  return { value, meaning: { 'zh-CN': zh, en }, compatibility: { 'zh-CN': zhCompatibility, en: enCompatibility } };
}

export const AGENT_PROPERTIES: Readonly<Record<string, AgentProperty>> = {
  tangrow_kind: property(values('capture', 'note', 'project', 'area', 'draft', 'card', 'hub', 'literature', 'clip', 'task', 'focus', 'habit', 'activity', 'wiki'),
    '内容角色。', 'The note’s role.',
    '保留已有种类和未知值。`draft` 代表稿件，`wiki` 留给规划中的主题百科。', 'Preserve existing and unknown roles. `draft` means manuscript. `wiki` is reserved for the planned topic wiki.'),
  tangrow_id: property(text, '知识对象的稳定身份。新建知识对象及提炼产物采用 UUID。', 'Stable identity for a knowledge object. New knowledge objects and derivation outputs use UUIDs.',
    '旧对象可以缺少 ID 或沿用已有合法标识。ID 不参与笔记链接语法。', 'A legacy note can omit the ID or keep a valid older ID. IDs do not participate in note link syntax.'),
  created: property(dateTime, '创建时的 ISO 时间。', 'Creation time in ISO format.',
    '沿用已有字段，回顾、移动和角色变化都不刷新。', 'Preserve the existing value through reviews, moves and role changes.'),
  tangrow_source: property(link, '旧关联或处理速记时登记的单条来源链接。', 'Legacy association or single source link recorded when processing a capture.',
    '只有带处理凭据等证据的旧数据才计作提炼来源。', 'Counts as a derivation source only when the old data includes evidence such as a capture action receipt.'),
  tangrow_sources: property(links, '有顺序的库内提炼来源链接，可含章节或块锚点。', 'Ordered vault links to derivation sources. Links may include section or block anchors.',
    '读取兼容旧单值，新写入采用列表。保留外部 `source` 和旧 `tangrow_source`。', 'Reads accept a legacy single value. New writes use a list. Preserve external `source` and legacy `tangrow_source`.'),
  tangrow_stage: property(values('seed', 'growing', 'evergreen'), '卡片成熟度。', 'Card maturity.',
    '仅用于卡片。缺失显示未设置，新卡片默认 `seed`。', 'Cards only. An absent value is unset. New cards start at `seed`.'),
  tangrow_parent: property(link, '一条指向父卡片的库内链接。', 'One vault link to a parent card.',
    '可选。禁止自环和已知循环，异常旧数据只提示。', 'Optional. Self-links and known cycles are disallowed. Legacy anomalies are reported.'),
  tangrow_materials: property(links, '稿件候选素材链接的有序列表。', 'Ordered list of a manuscript’s candidate material links.',
    '同一文件的不同章节可分别收集，读取兼容旧单值。', 'Different sections of one file can be collected separately. Reads accept a legacy single value.'),
  tangrow_project: property(link, '关联到所属项目笔记。', 'Link to the project a note belongs to.',
    '文件的位置和角色保持原样。', 'The note keeps its location and role.'),
  tangrow_area: property(link, '项目所服务的领域笔记。', 'The area note a project serves.',
    '仅用于项目。根据用户明确选择写入或清除，最多关联一个领域。', 'Projects only. A user explicitly sets or clears the link. A project serves at most one area.'),
  tangrow_area_member: property(link, '关联到所属的独立领域笔记。', 'Link to the standalone area a note belongs to.',
    '用于与领域笔记同级的普通笔记。', 'Applies to ordinary notes alongside a standalone area note.'),
  tangrow_project_type: property(text, '用户命名的项目类型。', 'User-defined project type.',
    '规范项目笔记或根级项目笔记可选，留空显示为未分类。', 'Optional on the project’s canonical or root-level note. An absent value is uncategorized.'),
  tangrow_status: property(text, '笔记在对应工作流里的状态。', 'A note’s status in its workflow.',
    '普通笔记及项目新建时为 `open`，稿件初次保存为 `draft`。保留既有状态。', 'New notes and projects start at `open`. A newly saved manuscript starts at `draft`. Preserve existing statuses.'),
  tangrow_pin: property(flag, '是否已收藏。', 'Whether the note is pinned.', '可选。', 'Optional.'),
  tangrow_writing_stage: property(values('outline', 'drafting', 'revising', 'finished', 'published'), '稿件进度，从提纲到发布。', 'Manuscript progress from outline through publication.',
    '稿件专用，由用户明确操作写入。', 'Manuscripts only. Changes follow an explicit user action.'),
  tangrow_reviewed_at: property(dateTime, '最近一次明确完成回顾的 ISO 时间。', 'ISO time of the last explicitly completed review.',
    '打开文件或修改其他属性不计作回顾。', 'Opening a note or editing its other properties does not count as a review.'),
  tangrow_processed_at: property(dateTime, '速记被标记为已处理的 ISO 时间。', 'ISO time the capture was marked processed.',
    '缺失表示待处理。处理状态可恢复，原文和已有结果保留。', 'An absent value means pending. Processing status can be undone with the original and existing results preserved.'),
  tangrow_capture_result: property(link, '旧版速记处理的单条结果链接。', 'Legacy single capture result link.',
    '保留旧值。已有结果与多值属性合并读取。', 'Preserve the old value. Reads combine it with the list property.'),
  tangrow_capture_results: property(links, '多次速记处理累积的结果链接列表。', 'Result links accumulated from capture processing.',
    '仅速记。读取时与 `tangrow_capture_result` 归一并去重。', 'Captures only. Reads normalize and deduplicate these with `tangrow_capture_result`.'),
  tangrow_capture_task_results: property(links, '速记结果中指向任务总览的链接。', 'Capture result links pointing to the task overview.',
    '仅速记。报表核对总览中是否仍有来自原速记的任务和处理凭据。', 'Captures only. Reports look for the original capture’s task and receipt in the overview.'),
  tangrow_capture_processing: property({ type: 'object' }, '尚未完成的速记处理凭据。', 'Receipt for unfinished capture processing.',
    '由 Tangrow 管理，外部助手只读。', 'Managed by Tangrow. Read-only for external assistants.'),
  tangrow_capture_action_id: property(text, '速记处理生成产物时登记的操作身份。', 'Operation identity recorded on capture outputs.',
    '由 Tangrow 管理，外部助手只读。', 'Managed by Tangrow. Read-only for external assistants.'),
  tangrow_via: property(text, '由外部代理写入时的来源名称，如 `openclaw`、`hermes`。', 'Name of the outside agent that wrote the note, such as `openclaw` or `hermes`.',
    '插件只保留，不赋予行为。', 'Tangrow preserves it and gives it no behavior.'),
  tangrow_external_id: property(text, '外部代理写入时对应的消息标识，用于避免重复写入。', 'The message id an outside agent wrote the note for, used to avoid writing it twice.',
    '插件只保留，不赋予行为。', 'Tangrow preserves it and gives it no behavior.'),
  tangrow_derivation: property({ type: 'object' }, '尚未完成的提炼操作凭据。', 'Receipt for an unfinished derivation.',
    '临时版本化状态，由 Tangrow 管理。成功收尾后清除。', 'Temporary versioned state managed by Tangrow. Cleared after completion.'),
  tangrow_derivation_id: property(text, '产物所属提炼操作的身份。', 'Identity of the derivation that produced the note.',
    '与产物 ID 共同用于恢复，来源关系仍用来源链接。', 'Works with the output’s ID for recovery. Source relationships use source links.'),
  tangrow_origin: property(values('ai'), '正文初稿由整理引擎起草。', 'The organizing engine drafted the initial body.',
    '用户用自己的话改写后自行删除；Tangrow 不自动清除，也不按修改时间推断。', 'The user deletes it after rewriting in their own words. Tangrow never clears it or infers rewriting from modification times.'),
  tangrow_ai: property(flag, '`false` 表示这篇笔记不发送正文给模型。', '`false` excludes the note’s body from model requests.',
    '由用户手动设置。被排除的笔记即使被链接也只发送标题。', 'Set by the user. An excluded note is sent by title only even when linked.')
};

export const AGENT_PROPERTY_TABLE_MARKERS = ['<!-- tangrow:agent-property-table:start -->', '<!-- tangrow:agent-property-table:end -->'] as const;

export function renderAgentPropertyTable(): string {
  const header = ['| 字段 | 约定 | 兼容与范围 |', '| --- | --- | --- |'];
  const rows = Object.entries(AGENT_PROPERTIES).map(([key, { value, meaning, compatibility }]) => {
    const choices = Array.isArray(value.enum) ? ` ${value.enum.map((choice) => `\`${choice}\``).join(' / ')}` : '';
    const field = `\`${key}\``;
    return `| ${field} | ${meaning['zh-CN']}${choices} | ${compatibility['zh-CN']} |`;
  });
  return [...header, ...rows].join('\n');
}
