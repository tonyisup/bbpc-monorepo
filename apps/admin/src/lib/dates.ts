const PLAIN_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type FormatterOptions = Intl.DateTimeFormatOptions;

const DEFAULT_PLAIN_DATE_OPTIONS: FormatterOptions = {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
};

const DEFAULT_INSTANT_DATE_OPTIONS: FormatterOptions = {
  month: "short",
  day: "numeric",
  year: "numeric",
};

const pad = (value: number) => value.toString().padStart(2, "0");

const isValidDate = (value: Date) => !Number.isNaN(value.getTime());

export const toPlainDateString = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;

  if (typeof value === "string" && PLAIN_DATE_PATTERN.test(value)) {
    return value;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (!isValidDate(date)) return null;

  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

export const parsePlainDate = (value: string): Date => {
  if (!PLAIN_DATE_PATTERN.test(value)) {
    throw new Error(`Invalid plain date: ${value}`);
  }

  const [yearValue, monthValue, dayValue] = value.split("-");
  if (!yearValue || !monthValue || !dayValue) {
    throw new Error(`Invalid plain date: ${value}`);
  }

  const year = Number.parseInt(yearValue, 10);
  const month = Number.parseInt(monthValue, 10);
  const day = Number.parseInt(dayValue, 10);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid plain date: ${value}`);
  }

  return date;
};

export const formatPlainDate = (
  value: Date | string | null | undefined,
  options: FormatterOptions = DEFAULT_PLAIN_DATE_OPTIONS,
  locale?: string,
): string => {
  const plainDate = toPlainDateString(value);
  if (!plainDate) return "";

  return new Intl.DateTimeFormat(locale, {
    ...options,
    timeZone: "UTC",
  }).format(parsePlainDate(plainDate));
};

export const getPacificTodayPlainDate = (): string => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;

  if (!year || !month || !day) {
    throw new Error("Unable to derive Pacific date");
  }

  return `${year}-${month}-${day}`;
};

export const addDaysToPlainDate = (value: string, days: number): string => {
  const date = parsePlainDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

export const getPlainDateYear = (value: Date | string | null | undefined): number | null => {
  const plainDate = toPlainDateString(value);
  if (!plainDate) return null;

  return Number.parseInt(plainDate.slice(0, 4), 10);
};

export const formatInstantLocal = (
  value: Date | string | null | undefined,
  options: FormatterOptions = DEFAULT_INSTANT_DATE_OPTIONS,
  locale?: string,
): string => {
  if (!value) return "";

  const date = value instanceof Date ? value : new Date(value);
  if (!isValidDate(date)) return "";

  return new Intl.DateTimeFormat(locale, options).format(date);
};

// Values for <input type="datetime-local">, which uses the browser's time zone.
export const toDateTimeLocalValue = (value: number): string => {
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

export const parseDateTimeLocalValue = (value: string): number | null => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
};
