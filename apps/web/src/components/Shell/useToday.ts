import { localDate } from "@web/views/dates";
import { useEffect, useState } from "react";

/** The local date, checked every minute so the views move on at midnight. */
export function useToday(): string {
  const [today, setToday] = useState(() => localDate(new Date()));
  useEffect(() => {
    const timer = setInterval(() => setToday(localDate(new Date())), 60_000);
    return () => clearInterval(timer);
  }, []);
  return today;
}
