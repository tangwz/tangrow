export const date = (value: Date | null) => value?.toISOString().slice(0, 10);
export const after = (day: string, days: number) => date(new Date(Date.parse(day) + days * 86400000))!;
