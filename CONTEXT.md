# Family assistant

A shared organizer for one family: calendar, activities, tasks and lists, payments and the budget. A family's data is visible only to its own members.

## Language

### People

**Family admin**:
A member with a login who may manage the family's roster and logins, and decide whether the family allows connected apps.
_Avoid_: owner, parent (as a role)

### Calendar

**Activity**:
A weekly commitment of one or more members, such as choir or training, held on set weekdays and times for a season.
_Avoid_: class, course, schedule

**Termin**:
One occurrence of an activity for one person, on a day the activity's weekly times fall. Moving or cancelling a termin changes it for that person on that day only.
_Avoid_: occurrence, session, slot, block

**Event**:
A one-off happening on a date, or across several days, that members attend. A cancelled event stays in the calendar and can be restored.
_Avoid_: appointment, meeting (as the general word)

**Birthday**:
The date of birth of someone the family remembers every year, a member or a friend or relative.
_Avoid_: birth date record, anniversary

**Birthday party**:
An event someone attends to celebrate a birthday, such as "rođendan kod Anje". It is an event, not a birthday, even though Serbian calls both "rođendan".
_Avoid_: birthday, when the party is meant

### Tasks

**Task**:
Something a member should do, in a list or in the Inbox, with an optional due date and the members who should do it. "Podseti me da..." asks for a task.
_Avoid_: to-do, reminder (an event's reminder is something else)

**List**:
A named set of tasks, seen by the whole family or only by the member who made it. A shopping list is one the family shops from.
_Avoid_: project, folder

**Inbox**:
The tasks that belong to no list. Each is seen by the whole family or, marked "Samo ja", only by its owner.
_Avoid_: "no list" as a place, unsorted

**Repeat**:
One date of a repeating task. It can be done, moved to another day or skipped on its own, while the others stay.
_Avoid_: occurrence, instance

### School

**School break**:
Days with no school, on the same dates every year, for the children it covers.
_Avoid_: holiday, vacation

**Shift**:
When a child goes to school that week, in the morning or in the afternoon. For most children it changes every week.
_Avoid_: turn, rotation

### Money

**Payment**:
A bill the family has to pay, once or again and again, with a due date. Marking it paid records the payment and makes the expense by itself. Serbian "plaćanje".
_Avoid_: subscription; "račun", which means a receipt

**Instalment**:
One due date of a payment that repeats. It is paid, moved or skipped on its own, while the others stay. Serbian "rata".
_Avoid_: occurrence, instance

**Expense**:
Money already spent, typed in by a member or made by a paid payment or a receipt.
_Avoid_: transaction, cost

**Income**:
Money that came to the family, counted in one month's budget: a regular income that a member confirmed, or one that came once. Serbian "prihod".
_Avoid_: earnings; salary, as the general word

**Regular income**:
What the family expects to come every month, such as a salary, with its usual amount and day. It counts in a month once a member confirms that it came. Serbian "redovni prihod".
_Avoid_: recurring income

**Receipt**:
A Serbian fiscal receipt, saved from the link in its QR code as an expense with every item on it. Serbian "račun" or "fiskalni račun".
_Avoid_: bill, invoice

### History

**Change history**:
The record of who added, changed or deleted something in the family's data, and what changed from what to what, kept for 12 months. A change made through a connected app is marked as such next to the member's name.
_Avoid_: audit log, activity log; "history" alone, since payment history (which months were paid) and task history (which repeats were done) mean other things

### AI access

**Connected app**:
An AI app, such as Claude, ChatGPT or Claude Code, that a member allowed to act as them in the family's data. Every connection counts as its own connected app, even when one AI product is connected twice.
_Avoid_: client, grant, connector, integration, OAuth app
