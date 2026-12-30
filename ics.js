#!/usr/bin/env node
// Build a calendar (.ics) file from plans.csv for Apple Calendar, Google Calendar, etc.
//
//   node ics.js                          # today through the last date in plans.csv
//   node ics.js 2027-01-01               # from 2027-01-01 through the last date
//   node ics.js 2027-01-01 2027-03-31    # only this range (inclusive)
//   node ics.js --all                    # every lesson, past and future (for the published feed)
//   node ics.js -o ~/Desktop/church.ics  # choose the output file
//
// Each lesson becomes an 11:00 AM–12:00 PM event titled with the leaders'
// initials and short topic, e.g. "M&A Creation". The description has the full
// topic, leaders and scripture.
//
// Every event's UID comes from its date, so re-importing an updated file lets
// calendar apps match and update the events they already have.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv } from "./lib/csv.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PLANS_CSV = path.join(ROOT, "plans.csv");
const DEFAULT_OUTPUT = path.join(ROOT, "output", "childrens-church.ics");

const CALENDAR_NAME = "WVBC Children's Church";
const TIMEZONE = "America/Chicago";
const START_TIME = "110000";
const END_TIME = "120000";
const UID_DOMAIN = "wvbc-childrens-church";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// US Central time, so the 11:00 start stays correct across daylight saving.
const VTIMEZONE = [
  "BEGIN:VTIMEZONE",
  `TZID:${TIMEZONE}`,
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:-0600",
  "TZOFFSETTO:-0500",
  "TZNAME:CDT",
  "DTSTART:19700308T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:-0500",
  "TZOFFSETTO:-0600",
  "TZNAME:CST",
  "DTSTART:19701101T020000",
  "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
  "END:STANDARD",
  "END:VTIMEZONE",
];

function usage(message) {
  if (message) console.error(`ERROR: ${message}\n`);
  console.error("Usage: node ics.js [start YYYY-MM-DD] [end YYYY-MM-DD] [--all] [-o output.ics]");
  process.exit(1);
}

function parseArgs(argv) {
  const dates = [];
  let output = DEFAULT_OUTPUT;
  let all = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") usage();
    else if (arg === "--all") all = true;
    else if (arg === "-o" || arg === "--output") {
      if (!argv[i + 1]) usage(`${arg} needs a file path`);
      output = path.resolve(argv[++i]);
    } else if (ISO_DATE.test(arg)) dates.push(arg);
    else usage(`Unrecognized argument "${arg}" — dates must be YYYY-MM-DD`);
  }
  if (dates.length > 2) usage("Give at most a start date and an end date");
  if (all && dates.length) usage("--all can't be combined with dates");
  return { start: dates[0], end: dates[1], all, output };
}

function localToday() {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

// "Michael & Amy" -> "M&A"
const initials = (leaders) =>
  leaders.split(/\s*(?:&|,|\band\b)\s*/i).filter(Boolean).map((name) => name.trim()[0].toUpperCase()).join("&");

// "Noah's Ark — "Trust and Obey"" -> "Noah's Ark"
const shortTopic = (topic) => topic.split(" — ")[0].trim();

// RFC 5545 text escaping.
const escapeText = (s) => String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// Fold lines longer than 75 octets, without splitting a multi-byte character.
function fold(line) {
  const parts = [];
  let current = "", bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    const limit = parts.length ? 74 : 75; // continuation lines start with a space
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function buildEvent({ date, topic, scripture, leaders }, stamp, sequence) {
  const day = date.replace(/-/g, "");
  const summary = leaders ? `${initials(leaders)} ${shortTopic(topic)}` : shortTopic(topic);
  const description = [
    topic,
    `Leaders: ${leaders || "TBD"}`,
    scripture && `Scripture: ${scripture}`,
  ].filter(Boolean).join("\n");
  return [
    "BEGIN:VEVENT",
    `UID:${date}@${UID_DOMAIN}`,
    `DTSTAMP:${stamp}`,
    `SEQUENCE:${sequence}`,
    `DTSTART;TZID=${TIMEZONE}:${day}T${START_TIME}`,
    `DTEND;TZID=${TIMEZONE}:${day}T${END_TIME}`,
    `SUMMARY:${escapeText(summary)}`,
    `DESCRIPTION:${escapeText(description)}`,
    "END:VEVENT",
  ];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const plans = parseCsv(await fs.readFile(PLANS_CSV, "utf8"))
    .filter((r) => ISO_DATE.test(r[0]))
    .map(([date, topic = "", scripture = "", leaders = ""]) => ({
      date,
      topic: topic.trim(),
      scripture: scripture.trim(),
      leaders: leaders.trim(),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!plans.length) throw new Error(`No dated rows found in ${PLANS_CSV}`);

  const start = args.all ? plans[0].date : args.start ?? localToday();
  const end = args.end ?? plans.at(-1).date;
  if (args.end && start > end) usage(`Start date ${start} is after end date ${end}`);

  const selected = plans.filter((p) => p.date >= start && p.date <= end);
  if (!selected.length) {
    console.warn(`No lessons between ${start} and ${end}; nothing written.`);
    return;
  }

  // DTSTAMP and SEQUENCE grow with each run, so a re-imported file counts as newer.
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const sequence = Math.floor((now.getTime() - Date.UTC(2026, 0, 1)) / 60000);

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//WVBC//Children's Church//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(CALENDAR_NAME)}`,
    `X-WR-TIMEZONE:${TIMEZONE}`,
    ...VTIMEZONE,
    ...selected.flatMap((p) => buildEvent(p, stamp, sequence)),
    "END:VCALENDAR",
  ];

  await fs.mkdir(path.dirname(args.output), { recursive: true });
  await fs.writeFile(args.output, lines.map(fold).join("\r\n") + "\r\n");

  const missing = selected.filter((p) => !p.leaders).map((p) => p.date);
  console.log(`${path.relative(process.cwd(), args.output) || args.output}: ${selected.length} lesson(s), ${start} to ${end}`);
  if (missing.length) console.warn(`  WARNING: no leaders yet for ${missing.join(", ")}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
