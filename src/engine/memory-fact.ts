// The same closed vocabulary is used for intake and for the journal.
// No free-form conversation or model output can enter a log value.
export function statement(input: string) {
  const quote = input.trim().replace(/[。. ]$/u, '');
  const zh = /^我(习惯|通常)(?:在)?(早上|上午|中午|下午|晚上|周[一二三四五六日])(?:安排)?(写作|开会|阅读|编程|复盘|整理笔记|审稿|写报告|做计划|查资料)$/u.exec(quote);
  if (zh) return { quote, topic: zh[3]!, defer: zh[1] === '通常', value: zh[3] + ' · ' + zh[2] };
  const en = /^(I usually|I always) (write|read|code|review|plan|take notes|edit|meet) (in the morning|in the afternoon|in the evening|on weekdays)$/u.exec(quote);
  if (en) return { quote, topic: en[2]!, defer: en[1] === 'I usually', value: en[2] + ' · ' + en[3] };
  const month = /^(?:例子|示例)(?:用|换成|改用) *([1-9]|1[0-2]) *月那次(?:故障)?$/u.exec(quote);
  if (month) return { quote, topic: 'example', defer: false, value: '示例 · ' + month[1] + ' 月' };
  const example = /^Use the (January|February|March|April|May|June|July|August|September|October|November|December) example$/u.exec(quote);
  if (example) return { quote, topic: 'example', defer: false, value: 'example · ' + example[1] };
}

export function decisionText(raw: string) {
  return /^- (.+?)(?:（你说的 · \d{4}-\d\d-\d\d）| \(You said · \d{4}-\d\d-\d\d\))$/u.exec(raw)?.[1];
}

export function fromEntry(line: string) {
  if (!line.startsWith('- ')) return;
  return statement(line.slice(2).split(/（你说的 · | \(You said · /u)[0]!);
}

export function journalEntry(value: unknown) {
  if (typeof value !== 'string') return;
  const [what, when] = value.split(' · ');
  const options = ['我习惯' + when + what, 'I always ' + what + ' ' + when,
    '例子用' + when + '那次', 'Use the ' + when + ' example'];
  return options.map(statement).find(c => c?.value === value);
}

export function journalValue(value: unknown) {
  return journalEntry(value)?.value;
}
