import { looksLikeInstructions } from '../engine/injection';
import { dateInputValue } from '../task-lists';
import { plainMemoryText, timeSlot, workTopic } from '../engine/decision';

export function isSetting(text: string) {
  return /(?:简报|周末|brief|weekend).{0,16}(?:\d{1,2}[:：点时]|早上|晚上|时间|准备|不做|开启|关闭|开关|skip|disable|enable|schedule|time|on weekends)|(?:周末|weekends?).{0,12}(?:简报|brief)|(?:每天|每日|daily).{0,10}(?:最多|上限|预算|limit|budget)|(?:自动记忆|自动写入|日志开关)/iu.test(text);
}

const delegated = /你来选|你决定|替我选|你看着办|帮我选|你选|you (?:choose|decide|pick)|pick for me|remind me|提醒我|再提醒|先不记|不要记|别记|do(?:n't| not) remember/iu;
const sensitive = /健康|病|医疗|吃药|医院|诊断|手术|化疗|透析|产检|放疗|肿瘤|癌|就医|药方|处方|疫苗|住院|体检|复诊|药物|就诊|治疗|血压|怀孕|贷款|还款|房贷|投资|资产|理财|保险|预算余额|女儿|儿子|妻子|丈夫|伴侣|爸|妈|爷爷|奶奶|兄弟|姐妹|财务|收[入支]|工资|薪[水资]|账户|银行|信用卡|家庭|家人|父母|孩子|爱人|证件|身份证|护照|密码|口令|密钥|验证码|\bpin\b|passcode|chemo|cancer|prescription|health|medical|doctor|medication|diagnos|surg|hospital|treatment|pregnan|therapy|mortgage|debt|investment|loan|credit|wife|husband|sibling|mother|father|daughter|\bson\b|financ|bank|salar|credit card|family|children|passport|password|secret key|\d[\d -]{6,}\d/iu;
const clean = (text: string) => text.replace(/[。.!！]+$/u, '').trim();
const lasting = /^(?:以后|今后|从现在起|每次|以后都|总是|一直|请记住|from now on|always|never|in future|going forward)/iu;

export function preference(input: string) {
  const text = clean(input);
  if (!plainMemoryText(text) || text.length > 300 || delegated.test(text) || isSetting(text)
    || looksLikeInstructions(text) || /[?？]/u.test(text)) return;
  const explicit = lasting.test(text);
  if (!explicit && (/^(?:我决定|I decided)/iu.test(text) || !/(?:简报|回答|回复|查找|写作|brief|repl(?:y|ies)|answer).{0,16}(?:别|不|只|用|先|排在|短|长|omit|avoid|use)|(?:不要|别|只|please|avoid|omit|use).{0,24}(?:简报|回答|回复|brief|answer|repl)/iu.test(text))) return;
  const rule = text.replace(/^(?:以后|今后|从现在起)(?:都)?[，, ]*/u, '').replace(/^from now on,?\s+/iu, '')
    .replace(/简报(?:里)?(?:别列|不要列)/u, '简报不列').trim();
  if (rule && !/^(?:都)?(?:这样|那样)$/u.test(rule)) return { rule, explicit };
}

export function decision(input: string, hint?: string) {
  if (!plainMemoryText(input) || /@|[~`]|(?:你说的|我看到的|You said|I noticed) · /iu.test(input) || delegated.test(input) || isSetting(input) || preference(input)
    || looksLikeInstructions(input) || /[?？]|(?:可能|如果|猜|假设|也许|好像|据说|笔记(?:里|上)|原文|任务写|网页|引用|推测|might|maybe|suppose|perhaps|if I|according to|the note says|quoted)/iu.test(input)) return;
  const clauses = clean(input).split(/[。！!？?；;]|\.(?=\s|$)/u).map(s => s.trim()).filter(Boolean);
  const matched = hint && clauses.includes(clean(hint)) ? clean(hint) : undefined;
  const candidate = matched ?? (clauses.length === 1 ? clauses[0] : undefined);
  if (!candidate || candidate.length > 180) return;
  if (!workTopic.test(candidate) || /^[-*+>]|^["'“「『]/u.test(candidate)) return;
  const slot = /^(?:我(?:们)?决定)?(?:写作|会议|评审|复盘)排在(.+)$/u.exec(candidate)?.[1];
  if (slot && !timeSlot(slot.trim())) return;
  const day = slot && /^\d{4}-\d\d-\d\d/u.exec(slot.trim())?.[0];
  if (sensitive.test(input) && !(day && dateInputValue(day) && candidate === clean(input))) return;
  if (!matched && !slot && !/^(?:我(?:们)?决定)?[^，,：:。]{0,30}(?:例子|案例|示例)(?:就用|改用|用|换成|选)[^，,：:。]{1,48}$/u.test(candidate)) return;
  const explicit = /^(?:我(?:们)?(?:已经|已)?(?:决定|选定|确定|同意|约好|习惯)|就定|决定|定了|I (?:decided|chose|agreed|usually)|we (?:decided|agreed))/iu;
  if (!explicit.test(candidate) && !/(?:例子|方案|案例|示例|版本|时间).{0,12}(?:就用|改用|用|换成|选|定在)|(?:我|我们).{1,20}(?:约好|约在|习惯)|(?:use|choose|switch to) .{1,56}(?:example|chapter)/iu.test(candidate)) return;
  const text = candidate.replace(/^(?:我(?:们)?(?:已经|已)?(?:决定|选定|确定)|就定|决定|定了)[：:，, ]*/u, '')
    .replace(/^(?:I|we) (?:decided|chose|agreed) (?:to )?/iu, '').replace(/(?:改用|换成|就用)/u, '用').replace(/\s+/gu, ' ').trim();
  return text.length >= 3 ? text : undefined;
}

export function confirmedDetail(input: string) {
  const statement = clean(input);
  const personal = /^我(?:决定|计划|打算|需要|准备|要|将|正在|已经|在)?(?:今天|明天|后天|今年|明年|下个月|(?:每|本|下)?(?:周|星期)[一二三四五六日天]?)?(?:上午|下午|晚上)?(?:要|将|需要|准备)?(?:去|在)?(?:体检|做体检|做手术|住院|医院(?:就诊|复诊)?|就诊|复诊|打疫苗|接种疫苗|吃药|接受治疗|做透析|做产检|还房贷|提前还房贷|还贷款)(?:了)?$/u;
  const appointment = /^(?:I (?:have|had|need|will have|am having|decided to have) (?:a (?:doctor['’]s|doctor|medical) appointment|surgery|a medical checkup)|I (?:am|was) in (?:the )?hospital|my (?:surgery|doctor['’]s appointment|medical checkup) is)(?: (?:today|tomorrow|next week|(?:on |next )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)))?$/iu;
  if (!personal.test(statement) && !appointment.test(statement)) return;
  const text = statement.replace(/^(?:我(?:们)?决定|决定)[：:，, ]*/u, '').replace(/^I decided to /iu, '').trim();
  if (!sensitive.test(text) || delegated.test(text) || isSetting(text) || looksLikeInstructions(text)
    || !plainMemoryText(text) || text.length > 200 || /[?？]|笔记|原文|网页|according to|the note says/iu.test(text)) return;
  return text;
}
