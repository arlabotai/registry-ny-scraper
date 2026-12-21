const NEW_YORK_TIME_ZONE = 'America/New_York';

export interface NewYorkClock {
  day: string;
  hour: number;
  time: string;
}

// The office PC's own clock is in another time zone: New York's date and hour are read from the instant itself.
export function getNewYorkClock(date: Date): NewYorkClock {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: NEW_YORK_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const values: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    values[part.type] = part.value;
  }
  return {
    day: `${values.year}-${values.month}-${values.day}`,
    hour: Number(values.hour),
    time: `${values.hour}:${values.minute}:${values.second}`,
  };
}
