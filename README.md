# coLearn-AI

coLearn-AI is a collaborative, AI-assisted learning platform designed to support **process-oriented, group-based learning** (POGIL-style) in programming and computer science education.

Unlike traditional systems that evaluate only final answers, coLearn-AI captures the **entire reasoning process**—including intermediate attempts, revisions, and AI-guided feedback—creating what we call a **persistent epistemic trace** of student learning.

---

## Core Idea

Modern AI tools make it easy for students to generate correct answers without engaging in the reasoning process. This creates a risk of **cognitive bypass**—students arriving at correct outputs without understanding how or why.

coLearn-AI addresses this by:

- Structuring collaboration through **group roles and turn-taking**
- Restricting AI to a **scaffolding role (not answer generation)**
- Recording all interactions in an **append-only history**
- Requiring reasoning as a condition for progress

---

## Key Features

- Small-group collaborative workflow
- Single active participant model
- AI-assisted feedback (not answers)
- Persistent submission history
- Multi-modal activities (text, Python, C++)

---

## Architecture (High-Level)

Browser → nginx → Node/Express → MariaDB  
                 ↘ Socket.IO  
                 ↘ C++ Runner (Docker)

---

## Installation

The recommended install method is the three-stage server install flow in this repo:

- [colearn_install_README.md](colearn_install_README.md)
- [install.conf.template](install.conf.template)
- [deploy.conf.template](deploy.conf.template)
- [01_server_bootstrap.sh](01_server_bootstrap.sh)
- [02_app_deploy.sh](02_app_deploy.sh)
- [03_post_install_check.sh](03_post_install_check.sh)

For a fresh install or a brand-new server, the repo must include an up-to-date `schema.sql` snapshot at the repo root. After importing that snapshot, the install scripts also run `migrations/run-all.sh` so the database lands on the latest schema. Migrations are applied once each and recorded in `schema_migrations`; see [migrations/README.md](migrations/README.md), which also covers the fingerprint check that past work is unchanged after an upgrade.

To update a running server, use [scripts/upgrade.sh](scripts/upgrade.sh): it builds and tests the new version beside the running one, backs up, migrates, checks past work and undoes itself if anything is wrong. See [docs/upgrading.md](docs/upgrading.md).

Typical install flow:

1. Run [01_server_bootstrap.sh](01_server_bootstrap.sh) as `root`
2. Run [02_app_deploy.sh](02_app_deploy.sh) as the application user
3. Run [03_post_install_check.sh](03_post_install_check.sh) to verify the deployment

The older one-shot installer, [install_colearn_ai.sh](install_colearn_ai.sh), is still in the repo, but it is not the recommended default path for new installs.

For local classroom or lab servers behind a firewall, it is normal to run without SSL while still enabling the Docker-based C++ runner:

- set `ENABLE_CERTBOT=0` in `install.conf`
- keep Docker and the C++ runner enabled if students need local code execution
- use `http://...` for `CLIENT_ORIGIN` in `deploy.conf`
- make `DOMAIN`, `WWW_DOMAIN`, and `CLIENT_ORIGIN` match the exact hostname students will use in their browser

For example, if students will browse to `http://10.192.145.179`, then use:

```bash
DOMAIN=10.192.145.179
WWW_DOMAIN=10.192.145.179
CLIENT_ORIGIN=http://10.192.145.179
```

### Sign-in settings on each server

Check these in `server/.env` **before** updating a server, then restart it:

| Setting | Why |
|---|---|
| `SESSION_SECRET`: a long random value, for example from `openssl rand -hex 32`, different on each server | Signs the login cookies. With `NODE_ENV=production` the server does not start when it is missing, empty or still an example value. Without `NODE_ENV=production` it uses a random value for that run and logs a warning. |
| `NODE_ENV=production` | The install scripts set it. Add it by hand to a server that was set up another way. |

In nginx, the `/api/` block must contain `proxy_set_header X-Forwarded-Proto $scheme;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` (the install scripts and `sample-nginx.conf` have them). The first makes the login cookie Secure on an https site; without it login still works, but the cookie is not marked Secure. The second lets the limits below tell visitors apart. nginx must run on the same machine as the server.

To check after an update: log in over https and look at the `connect.sid` cookie in the browser's developer tools; it should be marked Secure. On an http-only server, and in local development, it is not.

Registration and password reset codes last 15 minutes and allow five guesses. An email address can ask for 3 codes in 15 minutes and 10 in a day; a network address for 200 in an hour. Neither page says whether an email address has an account. If a code cannot be mailed, only the server log shows it (`Could not send`).

---

## Research Statistics and Observation View

coLearn-AI reconstructs research measures (participation, AI gating, revision, timing, instructor interventions) from the interaction trace it already keeps. Raw events stay the source of truth; statistics are computed on request. Design decisions and phases: [docs/research-statistics-plan.md](docs/research-statistics-plan.md).

### Who can use it

- **Root:** all courses.
- **Instructors and creators:** the courses they teach, also as a co-instructor, and the courses of classes they created.
- **Teaching assistants** do not see it.
- Students never see it.

### Requirements

| Requirement | Needed for | How |
|---|---|---|
| Migration `025` (`group_activity_slices` table) | Observation view activity strip, idle timer, time-on-task data | `migrations/run-all.sh`, or `bash migrations/025_2026-10-06_add_group_activity_slices.sh`. **Run it before restarting the server**: without the table, recording turns itself off (one log warning) until the next restart. |
| Migration `026` (`instructor_observations` table) | Observation tags | `migrations/run-all.sh`, or `bash migrations/026_2026-10-06_add_instructor_observations.sh` |
| Migration `027` (`activity_instances.ended_at`) | Ended – incomplete | `migrations/run-all.sh`. The server also adds the column on first use. |
| Migration `034` (`research_students` table) | Every statistic and export | `migrations/run-all.sh`, before restarting the server |
| `RESEARCH_ID_SECRET` in `server/.env` (16+ characters, keep private) | The four row-level research datasets on the Exports tab (the aggregate CSV does not need it) | Set once and never change it: changing it changes every research ID. |
| Server restart and client build | Any update to these features | As for any deploy. |

Everything else uses existing tables. Turn changes and instructor actions are written to the existing `audit_log`.

### What is recorded

All recording is fire-and-forget and never blocks or fails a classroom request. **No answer content is added by these features.**

| Recorded | Where | When |
|---|---|---|
| Active-student changes, with the reason (`rotation_after_submit`, `instructor_rotate`, `absent_reassigned`, `all_absent`, `claimed`, `group_setup`, `solo_join`, `cleared_on_completion`) | `audit_log` (`active_student_changed`) | Every change |
| Instructor force-advance | `audit_log` (`instructor_force_advance`) | Every force-advance |
| Instructor pause and resume | `audit_log` (`activity_paused`, `activity_resumed`) | For each run whose pause state changes. Paused time is removed from every duration, idle timer, and section clock: students cannot act while paused, so it never counts as idle or as time spent. |
| Students arriving in and leaving a run (first heartbeat after 90+ s away, with their previous heartbeat; leave beacon) | `audit_log` (`member_joined`, `member_left`) | Each arrival and departure. Time when no student member is in the activity is removed from every duration, like a pause, so a group that leaves an unfinished activity and returns later is not credited with the time between. |
| Activity per student per 10-second slice: edits, code runs, submits, Local Sandbox work, AI evaluation in progress | `group_activity_slices` | At most one write per student, kind, and slice |
| Instructor observation tags, with context (question group, whether it has code, active student, seconds since last activity, AI evaluation in progress, last AI decision) | `instructor_observations` | When an instructor taps a tag (undo deletes it) |

These records exist only from the day they were deployed. Runs that began before then are labeled as having **no** or **partial** turn data, and turn-based statistics leave them out; submit-based statistics (AI gating, revision, submit balance) cover all history.

### Activity versions

Every change to an activity's text is kept as a version (`activity_versions`, migration `031`); **History** in the editor lists them, shows what changed, and restores one as a new version.

- A group works on one version from the moment a student first opens it (`activity_instances.activity_version_id`). Later edits never change what it sees, how it is graded, or how its answers read in research. Groups nobody has opened follow the activity.
- To give a class a correction, use **Move … to version N** in History: groups still working, or finished tests that will be regraded with a corrected key. Each answer stays with the question of the same name (`\question[2a]{...}`, see [MarkUp.md](MarkUp.md)). The editor names every question, and an activity that had no names keeps its old numbers as names, so this is safe after questions were moved or added.
- Demos and sandbox runs always show the current text. Clearing a run or a practice test starts it over on the current version.
- An activity that is still a linked Google Doc gets a version when a student opens it, from the Doc's text at that moment.

Code that reads an activity for a group must go through `server/activities/versions.js` (`RUN_SOURCE`, `loadRunSource`), and code that changes the text through `changeActivityText`.

### Research Statistics pages (`/research`, "Research" in the navigation bar)

1. Choose courses, and optionally a date range, group size, question type, and idle threshold (default 10 minutes: longer gaps count only up to the threshold).
2. Press **Generate**. The first time, and whenever a class has a new student, you choose the students first: everyone starts checked, and you uncheck whoever did not agree to take part. See *Students who did not agree* below.
3. Use the tabs: **Overview** (scale, data coverage, excluded records), **Participation**, **AI Gating**, **Revision**, **Time**, **Group Size**, **Question Type**, **Over Time** (by week, activity order, or course), **Interventions**, **Exports**.

Every rate shows its numerator and denominator (for example *23.2% · 527 / 2,269*); distributions show median, mean, range, and N. The selection is kept in the page address, so a view can be bookmarked or shared.

**Excluded, and counted on the Overview tab:** runs with a student left out of the research, tests, instructor sandbox runs, demo classes, groups with no student members, runs outside the date range, duplicate trace rows, and survey activities (`\mode{survey}`, or a group activity with only survey questions). Survey questions (ungraded multiple choice) inside other activities are not counted as AI decisions.

**Students who did not agree.** A student who is left out takes every run they were in along, for the whole group: the others answered together with them, so removing one person's rows would not remove their part. That includes runs where they answered and were taken out of the group later. The choice is saved per class and holds for everyone who researches that class, for every statistic and export, and for the administrator's Statistics page. The server computes nothing for a class until every student was decided about. A student left out of one class is pointed out, and starts unchecked, in your other classes. **Choose students** above the tabs changes the choice; putting someone back asks for a second look. Grades, answers, View Groups and its Summary do not change. Files exported earlier are not changed: export them again and delete the old ones. (`research_students`, migration `034`, `server/research/participants.js`; run the migration before restarting the server.)

**Question types** come from the optional `\questiontype{...}` tag (see [MarkUp.md](MarkUp.md)); untagged questions count as `unknown`.

**Exports tab:** `aggregate_statistics.csv` (every statistic on the pages) and four row-level datasets for the same selection:

| Dataset | One row per |
|---|---|
| `question_attempts.csv` | AI-evaluated attempt: submitter, decision, time since the previous attempt, how the question ended |
| `feedback_revision_pairs.csv` | Answer the AI sent back: answer before, feedback, answer after, change size, next decision (contains answer text) |
| `group_participation.csv` | Run: submit and turn balance, skipped turns, interventions, question outcomes, time |
| `student_longitudinal.csv` | Student per run: submits, share of group submits, attempts and decisions, turns |

Students, groups, and instructors appear only as pseudonymous IDs (`S-…`, `G-…`, `I-…`, HMAC with `RESEARCH_ID_SECRET`), the same in every export; names and emails are never exported. Times are UTC. Turn columns are blank for runs without full turn data. `activity_version` is the saved version of the activity the group worked on (blank if it follows the current text), and every statistic reads a group's answers against that version.

**Checking one run:** `GET /api/research/runs/<instanceId>` returns how a single run was reconstructed (submits, attempts and outcomes, turns, interventions), for comparing against what happened in class.

### Observation view (View Groups page)

Use the **Classic | Observation** switch at the top of View Groups (remembered per browser). Classic is unchanged. Observation adds, for each group:

- **Section status:** the current section and its time (for example *6:30 of 12 min*), or *+4:10 over* in amber.
- **Idle timer:** time since the group's last activity, red after 2 minutes. AI evaluation counts as activity, not idle. While the activity is paused, the timer reads *paused* and stops; section clocks stop too, and paused time shows on the strip as gray hatching.
- **Activity strip**, from the start (left) to now (right), scaled to the activity's planned time (the sum of `\section{...}{minutes}`):
  - green: the group was active; light green: only teammates working in their Local Sandbox; white: idle;
  - yellow: activity after the group passed its current section's minutes (the section clock starts when the group enters the section);
  - once the activity runs past its planned time, the strip compresses to fit and a dashed line marks the planned end;
  - dots below: submits (blue accepted, red sent back).

**Observation tags.** Each group card has eight buttons for what you see: **Talk** (discussing), **Code** (all coding; only when the current question group has code), **Watch** (one drives, others watch), **Quiet** (silent, on task), **Help** (asking for help), **Frust** (frustrated), **Off** (off topic), **?** (can't tell). A tag is saved at once, shows as a small square above the strip, and can be undone for 10 seconds. The round **i** button next to a group's timer badge opens a key to the strip colors and the tags, with the cues for each tag.

The view refreshes every 10 seconds. If it says recording or observations are not set up, migration `025` or `026` has not been run on that server.

---

## Co-instructors and teaching assistants

The class's instructor adds people who help on the **People** tab, by the email of their account, and can change their role or remove them there. The role counts in that class only: the same person can be a student in another class, and a student's account can be a TA.

| | Co-instructor | Teaching assistant |
|---|---|---|
| Run activities live, move the turn, place late students in a group | yes | yes |
| See all work and results, grade, mark as reviewed | yes | yes |
| View as student, preview activities | yes | yes |
| Set up activities, change the schedule, hide activities, reopen tests, choose the AI model | yes | no |
| Clear or delete a group's or student's work | yes | no |
| Change the class's details and its students | yes | no |
| Research statistics, Summary and Observation view | with an instructor's account | no |
| Delete the class, change its teaching staff | no | no |

- Someone who has work in the class as a student cannot also help teach it. Whoever only joined it stops being one of its students.
- An instructor's account that joins with the class code can still run the class, as before. It is listed on the People tab, where the instructor can give it a role or remove it.
- Editing the library's activities still depends on the account's own role.

The roles are in `course_staff` (migration `033`, `server/courses/staff.js`); what they may do is decided in `server/middleware/access.js`. Run the migration before restarting the server: every access check reads this table.

---

## Schedule: units and dates

The **Schedule** tab of a class groups its activities, assignments and quizzes/tests into units ("Week 3", "Lists"), puts them in order, and sets when each one opens, when an assignment is due, and how many minutes a test lasts. All of it can be set before any groups exist; setting up the activity then uses these dates.

- **Opens.** Before this date students see the activity in their list with its opening date, but can't open it; the server refuses (`403`/`409`), also by a direct link. Finished work can always be looked at again. A test's page opens early and waits for the start; the server sends the questions only then. After the end, a student who has saved answers still has them handed in; one who never took the test sees that it is closed, and nothing is handed in.
- **Hidden** activities are not listed for students at all.
- **Dates for one group or student.** Changing the date of a single run on View Groups (extra time) changes only that run. A later change to the class's date reaches every unsubmitted run that still had the class's old date, and leaves the others alone; the Schedule tab shows how many have their own dates.
- **Deleting a unit** keeps its activities; they move to "Without a unit".

Units are in `course_units` and the settings per activity in `course_items` (migration `032`, `server/courses/schedule.js`). An activity with nothing saved shows the dates most of its groups have, so classes set up earlier need no conversion. Times are stored in UTC and shown in the reader's own time zone.

---

## Ended – incomplete

A **group activity** run is ended when every student member has been away for **15 minutes** before finishing. The run must have at least one group submit. "Away" means no heartbeat; closing the page counts at once.

- **Students** see *Ended – incomplete*. They can open the run, review their answers, the AI feedback, and the history, and run or edit code in their Local Sandbox (not saved). They can't change answers, submit, or use the AI assistant; the server rejects these with `409 ACTIVITY_ENDED`.
- **Instructors** see *Ended – incomplete* on View Groups (and "ended" on the course progress grid). **Reopen** lets the group continue where they stopped.
- **Not included:** tests, assignments, demos, demo classes, sandbox runs, and runs whose students left more than a day before this feature was deployed.
- **Research statistics:** each run is *completed*, *ended incomplete*, or *in progress* (Overview → Runs by status; `run_status` in every export). Activity after a run ended is not counted.

The check runs every minute (`server/research/autoEnd.js`). Events: `activity_ended_incomplete`, `activity_reopened` in `audit_log`.

---

## Coaching in group activities

When a group submits its answers, the AI does not grade them. It notes which ideas are present, missing or wrong (`server/coaching/notes.js`), and fixed rules choose what is said about each question from those notes, the time used and how the group works (`server/coaching/rules.js`). `MarkUp.md` describes what students see and what authors can set.

- **The server keeps the clock** (`server/coaching/clock.js`). Students' pages report every 10 seconds; the server decides when **Continue** appears and when a group goes on.
- **A group never leaves unfinished work without a review** of what was good and what was missing. What was open stays marked in the saved answers.
- **If the AI cannot be reached**, the answers are saved, **Continue** appears, and nobody is told that something is wrong.
- **Stored:** `coaching_groups` holds the current state of each question group of a run, with what was said about each question (`told` in its notes); `coaching_replies` holds every reply with the AI's notes. Both are removed with the run.
- **Before restarting the server**, run migration `029` (`migrations/run-all.sh`). Without it, groups can answer and go on, but get no coaching.

Tests, assignments and practice tests are graded separately and are not affected.

---

## AI models

The system can use **OpenAI** or **Anthropic** (Claude). Everything is set in `server/.env`; restart the server after a change. Model names change as providers retire them, so update these settings rather than the code.

### Using Anthropic

```bash
AI_PROVIDER=anthropic
ANTHROPIC_API_KEY=...
AI_MODEL=claude-opus-5-6
AI_MODEL_CHOICES=claude-opus-5-6,claude-sonnet-5-6,claude-haiku-5-5,gpt-6-luna
AI_FALLBACK_MODEL=gpt-6-luna
AI_MONTHLY_BUDGET=300
```

To go back to OpenAI, set `AI_PROVIDER=openai`. A server with none of these lines uses OpenAI with the `OPENAI_*` settings below. Run the database migrations too (`028`): without it the AI works, but no use is recorded and instructors cannot choose a model.

| Setting | Default | Meaning |
|---|---|---|
| `AI_PROVIDER` | told by `AI_MODEL`, else `openai` | `openai` or `anthropic`: the provider of the default model. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | none | A key for each provider in use, the fallback's included. |
| `AI_MODEL` | `claude-opus-5-6` for Anthropic, `OPENAI_MODEL` for OpenAI | The default model for everything. Ignored if it belongs to the other provider. |
| `AI_MODEL_CHOICES` | the three Claude models above for Anthropic; none for OpenAI | What an instructor may choose for a group activity. Providers can be mixed; a model whose provider has no key is left out. With one choice there is no menu. |
| `AI_GRADING_MODEL` | `AI_MODEL` | Everything `OPENAI_GRADING_MODEL` covers, for either provider. |
| `AI_FALLBACK_MODEL` | none | Answers when a model fails, takes too long, declines, or the budget is used up. |
| `AI_MONTHLY_BUDGET` | none | Dollars a month for this server. |
| `AI_PRICES` | built in | Prices for the cost estimates, per million tokens: `model:input/cached/output`, comma-separated. Needed only for a model the server does not know, or after a price change (`server/ai/pricing.js`). |

A model whose name starts with `claude-` goes to Anthropic; any other goes to OpenAI.

**Choosing a model for a class.** Instructors choose the model for a group activity on **Group Setup** before class, or on **View Groups** during class. It applies to every group from its next submit, and to `\ai` blocks that name no model. The choice is kept per course and activity (`activity_ai_models`) and logged (`ai_model_changed` in `audit_log`). Demo visitors cannot change it.

**Tests and assignments** always use the server's grading model, so everyone is graded alike: no choice, no fallback, and no switch when the budget is used up. If that model fails, the question says so and can be regraded.

**When the AI fails.** The fallback model is asked. If that fails too, or there is none, a group is told that its answer is saved but could not be reviewed, and may continue.

**Use and cost.** Every call is recorded in `ai_usage`: time, activity, run, purpose, model, tokens, estimated cost, how long it took, and how it ended. Never a prompt, an answer, or a student. View Groups shows the totals for the activity and each group, refreshed every 10 seconds, and the server's month (UTC, like the providers' bills). Costs are estimates from list prices; the provider's bill is exact.

**Budget.** At 80% of `AI_MONTHLY_BUDGET`, View Groups shows a warning. At 100%, everything except the grading of tests and assignments moves to `AI_FALLBACK_MODEL` until the next month. Without a fallback, nothing changes. Set a spend limit with the provider as well: that one is a hard stop.

### OpenAI models and lists

A missing setting uses the default shown. With `AI_PROVIDER=anthropic`, `OPENAI_MODEL` and `OPENAI_GRADING_MODEL` are not used, and the two lists start with `AI_MODEL` (and are `AI_MODEL_CHOICES` when not set).

| Setting | Default | Used for |
|---|---|---|
| `OPENAI_MODEL` | `gpt-6-luna` | Group activities: coaching on written answers and code. |
| `OPENAI_GRADING_MODEL` | `OPENAI_MODEL` | Grading tests, assignments, and practice checks (including **Grade This Question** and **Regrade**); answering a student's question in a group activity; the **Summary** AI review. |
| `AI_BLOCK_MODELS` | `gpt-6-luna,gpt-4o-mini` | Models an `\ai` block may use, comma-separated. The **first is the default**. |
| `CREATOR_MODELS` | `gpt-6-luna,gpt-6.1-terra` | The activity creator's model menu, comma-separated. The **first is the default**, and the only choice for demo creators. |

**Lists and retired models.** The editor and creator menus show these lists (from `/api/runtime/config`). An activity's `\aimodel{...}`, or a creator choice, that is **not in the list** — for example a model OpenAI has retired — quietly uses the list's first model, so old activities keep working. New activities leave out `\aimodel` unless the author picks a non-default model.

**Reasoning effort.** Reasoning models accept a `reasoning effort` that trades thinking (time, cost, output tokens) for quality. The accepted values depend on the model: `gpt-6` models take `none`, `low`, `medium`, `high`, `xhigh`, `max` (default `medium`); `gpt-5` models take `minimal`, `low`, `medium`, `high`. Blank means not sent (the model's own default). A value a model does not accept makes its calls fail, so check the model's page when changing models.

| Setting | Default | Used for |
|---|---|---|
| `AI_BLOCK_REASONING_EFFORT` | `low` | `\ai` blocks: short classroom help. |
| `FEEDBACK_REASONING_EFFORT` | blank | Coaching in group activities (`OPENAI_MODEL`). |
| `GRADING_REASONING_EFFORT` | blank | Everything that uses `OPENAI_GRADING_MODEL`. |
| `CREATOR_REASONING_EFFORT` | blank | The activity creator. |

**Claude** takes `low`, `medium`, `high`, `xhigh`, `max` in the same settings (`none` and `minimal` count as `low`). Blank means `low` for coaching and `medium` for grading and the creator.

Older OpenAI models (GPT-4 and earlier, e.g. `gpt-4o-mini`) are not reasoning models: they get no reasoning effort and use a temperature instead.

**Changing models** may call for new token limits (below): a model that reasons more needs more output tokens. The `AI tokens: used/limit` line on graded questions and the warnings in View Groups → **Summary** show when a limit is close or reached.

---

## AI token limits

Each AI call has a limit on how many tokens the model may produce (its *output tokens*). Reasoning models (everything newer than GPT-4: the `gpt-5` and `gpt-6` families and `o` models) count their hidden reasoning against this limit, so a large input — long code plus supporting files — can use it all up before any answer is written. The call then returns nothing.

Every limit can be set in `server/.env`; restart the server after changing one. A missing value, a value that is not a number, or a value under 100 uses the default.

| Setting | Default | Used for |
|---|---|---|
| `GRADING_TOKENS` | 2500 | AI grading of tests, assignments, and practice checks: one call for code and output, one for the written answer. Also **Grade This Question** and **Regrade**. |
| `PRACTICE_HINT_TOKENS` | 300 | The hint shown in practice mode after a wrong multiple-choice pick. |
| `COACHING_TOKENS` | 4000 | Group activities: the notes and reply for one question group. |
| `GROUP_FEEDBACK_TOKENS`, `CODE_FEEDBACK_TOKENS` | 700 | The earlier check of group answers, used only by pages opened before version 2.7. |
| `AI_BLOCK_TOKENS` | 1600 | `\ai` blocks (the inline AI assistant), for reasoning models. Older models such as `gpt-4o-mini` are capped at 500 or this value, whichever is smaller. |
| `CREATOR_DRAFT_TOKENS` | 3500 | Activity creator: writing a first draft of an activity. |
| `CREATOR_REVISION_TOKENS` | 3200 | Activity creator: revising one question. If the result is cut off, it retries once at double the limit. |
| `ACTIVITY_SUMMARY_TOKENS` | 4000 | View Groups → **Summary** → **Generate AI summary**. |
| `TRIAL_ANSWER_TOKENS` | 4000 | Creator Workbench → **Trial Run**: writing the answer (and code) for one question, and checking the feedback a near miss got. **Near miss, then fixed** writes two answers in one call and gets twice this limit. |

**Claude models** always think before answering, so a Claude call gets at least 4000 tokens (8000 in the activity creator) even when the setting is lower.

Raising a limit costs nothing on ordinary calls: the model uses only what it needs. It only allows long answers to finish.

**Token use on graded questions.** Instructors see a small line under each AI-graded score, e.g. `AI tokens: 840/2500` (tokens used by the last AI grade / `GRADING_TOKENS`); it turns red at 80% of the limit. **Grade This Question** shows the same in its preview. Students do not see it. It is saved with the grade as `<qid>AiTokens`, so it appears after the next grade or regrade.

**When a limit is reached**, it is recorded as an `ai_token_limit` event in `audit_log` (with the setting, its value, the model, and the run) and logged on the server as `[ai-token-limit]`. Instructors see it:

- **Graded questions** (tests, assignments, practice): the feedback says the grade did not finish, names the setting to raise, and asks for a regrade, instead of showing a silent 0. A failed grade is never reused as a cached result.
- **Group activities**: View Groups → **Summary** shows a warning listing how many times each setting ran out during that activity.
- **Activity creator** and **AI summary**: the error message names the setting.

## Trial Run (Creator Workbench)

**Trial Run** in the Creator Workbench tests an activity before students see it. It uses the text in the editor (unsaved changes included) and saves nothing.

For each question, the AI writes a correct answer (using `\sampleresponses`, `\feedbackprompt`, and the rubric when present). If the question has code, the code is run the way a student's **Run** button runs it: in the browser for `\python` and `\pythonturtle`, or on the remote runner for `\pythonremote` and `\cpp`, with any input the program reads. Edits the answer makes to `\file` blocks carry over to later questions. The answer and output then go to the grader for the activity's mode:

- **Group** (and demo): the coaching students get. It passes if the AI finds nothing missing or wrong.
- **Test, practice, assignment**: the scored grading used on submit. It passes with full marks. Questions without `\score` are not graded and are skipped.

**Near miss, then fixed** (the second choice in the Trial Run window) writes two answers per question: a near miss with one realistic mistake, then the correct answer. Both are run and graded. A question passes when:

- the mistake is noticed (group) or loses points (test, practice, assignment);
- its feedback points at the planted mistake (an AI check of the feedback);
- in group and practice mode, that feedback does not give the answer away;
- nothing is missing from the fixed answer, or it gets full marks.

The report lists each check, the planted mistake, and both attempts with their feedback.

**Fixing a failed question.** Each failed row has **Fix with AI**. It closes the report, selects that question, fills **AI Revise This Question** (in the Question Panel) with what the trial found -- the failed checks, the answers, their output, and the grader's feedback -- and proposes a revision. **Apply Revision** accepts it (nothing is saved until **Save**; **Undo** reverses it). To change it instead, edit the request text and propose again, or edit the question in the panel. Reopen **Trial Run** -- the results are still there -- and use **Re-run** on that row to check the fix. **Re-run** works on any row.

Multiple-choice questions are scored without AI and only checked for a keyed answer. Turtle drawings run but are not checked. The report shows each question's result, the grader's feedback, and the answer and output used. Each question costs one AI call for the answer and one for grading (correct answers), or one for the answers, two for grading, and one feedback check (near miss).

---

## Notes

- Fresh installs depend on a current repo-root `schema.sql` snapshot
- Install scripts also run `migrations/run-all.sh` to reach the latest schema
- Frontend uses same-origin API (`/api`)
- Database tests (`npm run test:db` in `server/`) refuse to run unless the database name ends in `_test`, so they cannot write into a real database. On a server, set `TEST_DB_NAME=<name>_test` in `server/.env` and create that database with `DB_NAME=<name>_test node -r dotenv/config scripts/setup-test-db.js`. CI uses its own `colearn_test` database.

---

## Author

James Skon  
Kenyon College
