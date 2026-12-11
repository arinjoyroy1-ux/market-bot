// The schedule: every 10 minutes on weekdays (UTC 01:00–10:59 = 06:30–16:29 IST).
// Snapshots at :20 and :50 from 09:20 to 15:50 IST; login reminders at :00 and :30 from 07:00 to 15:30 IST.
import {tick} from "./lib/core.mjs";

export default async () => {
  console.log(await tick());
};

export const config = {schedule: "*/10 1-10 * * 1-5"};
