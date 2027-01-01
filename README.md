# Family Assistant

[![CI](https://github.com/pajcho/family-assistant-react/actions/workflows/ci.yml/badge.svg)](https://github.com/pajcho/family-assistant-react/actions/workflows/ci.yml)
[![Deploy](https://github.com/pajcho/family-assistant-react/actions/workflows/deploy.yml/badge.svg)](https://github.com/pajcho/family-assistant-react/actions/workflows/deploy.yml)

**Family Assistant** is a mobile-first PWA for running a family's day in one place:
the children's activities, the school timetable, events, bills, the budget and shared lists.
The interface is in Serbian, with push reminders and realtime sync between family members.

**▶ App: [pajcho.github.io/family-assistant-react](https://pajcho.github.io/family-assistant-react/)**
(a private instance - an account inside the family is required)

|                    Today                    |                        Week                        |                     Month                      |
| :-----------------------------------------: | :------------------------------------------------: | :--------------------------------------------: |
|    ![Today](docs/screenshots/today.png)     |    ![Week](docs/screenshots/calendar-week.png)     | ![Month](docs/screenshots/calendar-month.png)  |
|                 **Budget**                  |                    **Payments**                    |                   **Tasks**                    |
|   ![Budget](docs/screenshots/budget.png)    |     ![Payments](docs/screenshots/payments.png)     |      ![Tasks](docs/screenshots/tasks.png)      |
|                 **School**                  |                      **Menu**                      |               **Global search**                |
|   ![School](docs/screenshots/school.png)    |         ![Menu](docs/screenshots/menu.png)         | ![Global search](docs/screenshots/search.png)  |
|                **Kid mode**                 |                  **Kid schedule**                  |                 **Dark theme**                 |
| ![Kid mode](docs/screenshots/kid-today.png) | ![Kid schedule](docs/screenshots/kid-schedule.png) | ![Dark theme](docs/screenshots/dark-theme.png) |

## Features

- 📅 **One agenda (Today / Calendar)** - activities, events, payments, birthdays and
  Google events in a single stream. The calendar is read as an agenda, a week or a month, with
  filters by type and by member, and everything missed sits at the top in the overdue section.
- 🎒 **Activities and the school timetable** - recurring sessions (weekly, A/B weeks, every N weeks),
  participants per member, plus school shifts that flip automatically, an A/B timetable
  and bell schedules that work out the time of every class on their own.
- 💳 **Payments** - one-off and recurring (monthly, weekly, a limited number of instalments),
  variable amounts, pausing, reminders N days ahead, and links to an activity,
  an event or a birthday (so a family can see what a hobby actually costs).
- 💱 **Multiple currencies** - an amount in EUR or USD is converted on entry at the official
  NBS middle rate and **frozen** together with that rate, so history is never re-converted.
- 📊 **Budget** - categories with monthly limits, income, an end-of-month projection,
  top shops and a spending trend. An expense is added by hand or by **scanning the fiscal QR code**
  (zxing-wasm in the browser, then pulling the receipt's line items).
- 📝 **Lists** - family-wide and personal, in realtime. Swipe actions, drag-and-drop ordering,
  markdown descriptions and a smart sort that groups a shopping list by aisle on its own.
- 🎂 **Birthdays** - ages, how many days are left, and linking a gift as a payment.
- 🔔 **Web Push** - a morning and an evening digest at the configured time and timezone,
  reminders before an event and an instant notification when someone in the house adds something.
  Idempotent through `notification_log`; dead subscriptions clean themselves up.
- 📆 **Google Calendar** - a one-way, read-only mirror with per-calendar privacy:
  not shared at all, only the time slot without details, or the whole event.
- 🧒 **Kid mode** - a child gets their own, entirely read-only app: what they have today, what is
  coming up soon and their school timetable, in a theme they pick themselves. A phone is linked
  with a QR code or an eight-character invite and then signs in with a PIN; there is no email and no
  password, and a parent can see the linked devices and revoke them at any time.
- 🔍 **Global search** (⌘K) across activities, events, payments, lists and birthdays.
- 📱 **PWA** - installs onto a phone, runs standalone, has a dark theme and
  a toast when a new version lands.

## Connect an AI app (MCP)

A family member can ask Claude or ChatGPT about the family's plans: what is on this week, which
bills are due, what is left of the budget. The AI app acts as that one signed-in member and sees
exactly what the member sees in the app.

- **It reads** the calendar, activities, school days and breaks, tasks, payments and what was paid
  before, incomes, expenses, the items on saved fiscal receipts and the budget, with their
  descriptions, notes and reminders. It also gives the link of a saved receipt.
- **It adds** events, lists, tasks and payments (also with a reminder or a repeat), shopping items,
  expenses, incomes, and a fiscal receipt from the link in its QR code.
- **It changes** what is already there: changes, moves or cancels an event, moves or cancels a
  termin, ticks tasks off and opens them again, changes a task, moves or skips one repeat, corrects
  an expense or an income, changes, pauses, moves or skips a payment, and marks one as paid (no
  money is moved).
- **It never deletes** anything, and it does not undo a payment or set up a regular income: that is
  done in the app.

A change it makes is marked "preko povezane aplikacije" in the change history, and a moved or
cancelled termin or payment carries the mark in its own window. Ticks and single repeats of a task,
and members added to an event or a payment, have no mark: the history leaves them out, whoever
changes them.

First, a family admin turns on **Settings > Povezane aplikacije**. Then each member connects their
own app with the server URL `https://tiokicffpbzqgrsqrkgt.supabase.co/functions/v1/mcp` and
signs in with their family account:

- **Claude Code:** `claude mcp add --transport http family https://tiokicffpbzqgrsqrkgt.supabase.co/functions/v1/mcp`,
  then `/mcp` to sign in. If sign-in fails with "Dynamic Client Registration rejected (HTTP 404)",
  run `claude mcp remove family`, add it again, start Claude Code, then `/mcp`.
- **The Claude app:** Customize > Connectors > Add > Add custom connector, paste the URL, Add, then
  Connect. One connection serves web, desktop and mobile, and Claude Code for the same Claude
  account. On Team and Enterprise plans an Owner adds the connector and members connect.
- **ChatGPT** (Plus or Pro, web only): chatgpt.com/plugins > + > Add custom MCP server, paste the
  URL, authentication OAuth, Create as a plugin. In a chat, type `@` and pick it.

Each member sees their own connections in Settings > Povezane aplikacije and can remove any of
them there.

**When a connection ends:**

- Access renews by itself while the app is in use.
- "Ukloni pristup", "Odjavi se" (it signs out every device) and a deleted login cut the app off
  at once.
- ChatGPT: click "Update access" if the chat shows it. If it shows only an error, as it does
  once an hour has passed since the connection ended, open chatgpt.com/plugins, open the app,
  then Settings, Disconnect, then Connect.
- Claude Code: `/mcp`, then Authenticate.
- The Claude app: Customize > Connectors, open the connector, then Connect.
- With the switch off, the app says so, and the same connections work again once a family admin
  turns it back on.

After a release that changes the tools, ChatGPT members reload them: "Refresh tools" on the app's
Settings page at chatgpt.com/plugins, or delete and re-add the app.

## Developing in Amp orbs

Fresh [Amp orbs](https://ampcode.com/docs/orbs) run [`.agents/setup`](.agents/setup) (Node 26,
pnpm, dependencies, Supabase CLI). `amp orb services ensure` then starts
[`.amp/services.yaml`](.amp/services.yaml): Docker, a local Supabase stack with every migration
applied, and the dev server on a portal. The app reaches that stack through the dev server's
`/supabase` proxy, so nothing talks to the production project. A new database gets the demo
family from [`scripts/seed-demo.ts`](scripts/seed-demo.ts) (sign in as `demo@porodica.test` /
`demo1234`) and keeps its data for the orb's lifetime. The first start in a new orb pulls about
8 GB of Supabase images and takes a minute or two.
