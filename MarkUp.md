# coLearn-AI / POGIL Markup Language Cheat Sheet

Full Specification

---

## Overview

This markup defines how to author interactive activities for coLearn-AI.

The system supports:

- Collaborative learning mode (AI-guided)
- Test / quiz mode (graded)
- Demo mode (all groups visible, per-student sandbox)
- Runnable Python blocks (with optional timeout)
- Runnable Python Remote blocks (with optional timeout)
- Runnable C++ blocks (with optional timeout)
- Runnable Python Turtle blocks (with window size + timeout)
- Editable, readonly, and shared (saved) file blocks
- Inline AI help blocks for guided student questions
- Structured AI feedback directives
- Structured scoring rubrics
- Tables with editable cells
- Images (with captions and width control)
- Hyperlinks

All interactive content must appear inside a `\questiongroup`.

---

## 1. Document Metadata

| Syntax | Description | Example |
|--------|-------------|---------|
| `\title{...}` | Activity display title | `\title{Greedy Algorithms Quiz}` |
| `\name{...}` | Unique internal identifier | `\name{greedyquiz}` |
| `\studentlevel{...}` | Target audience | `\studentlevel{Second Year}` |
| `\activitycontext{...}` | Introductory paragraph | `\activitycontext{This activity explores...}` |
| `\aicodeguidance{...}` | Global AI behavior rules | See AI Guidance section below |
| `\aimode{...}` | Praise on or off, and how light the check is | `\aimode{no-positive}` |
| `\language{...}` | Required language for AI feedback and inline AI help | `\language{Swedish}` |
| `\mode{group}` | Normal in-class group activity. This is also the default when no mode is set. | `\mode{group}` |
| `\mode{test}` | Graded assessment mode. Same behavior as `\test`. | `\mode{test}` |
| `\mode{demo}` | In-class demonstration mode. All question groups are visible, there is no submit button, and each student edits their own saved sandbox. | `\mode{demo}` |
| `\mode{practice}` | Individual practice test. Taken and graded like a test, then students can clear it and try again as often as they like. | `\mode{practice}` |
| `\test` | Marks activity as graded assessment | `\test` |
| `\section{...}` | Structural heading (non-interactive) | `\section{Introduction}` |

### Setting tags in the editor

These tags can also be set in the visual editor, which shows the tag each control
writes. Tags typed by hand show up in the same controls.

| Where | Settings |
|-------|----------|
| **Activity settings**, at the top of the editor | `\mode`, `\language`, `\studentlevel`, `\activitycontext`, `\aicodeguidance`, `\aimode` |
| Panel of a selected question group | title, section minutes |
| Panel of a selected question | `\sampleresponses`, `\feedbackprompt`, `\followupprompt`, `\questiontype`, `\cognitivetag`, `\aimode`, `\score`, `\multiplechoice`, `\textresponse`, `\responsemode` |

Notes:

- If no mode is set, the activity runs as `\mode{group}`.
- `\mode{group}` is the normal collaborative activity mode: each question group must be submitted before the next one opens.
- `\mode{test}` switches the activity into grading mode. `\test` is still supported as a legacy alias.
- `\mode{demo}` opens every question group at once, hides submit controls, and saves each student's answers/code separately.
- `\mode{practice}` is set up like an assignment (one run per student) but works like a test. Students answer the whole thing, then press **Submit Practice Test**. Every question is graded the way a test is: each one shows its score and feedback on what was right, what was missed and why, and a question that lost points also shows the correct answer (the `\multiplechoice` key, or the first `\sampleresponses` answer). Multiple choice is scored without AI. The total score shows at the top. **Clear and Retry** then erases the student's answers and score so they can take it again from the start; earlier attempts are not kept. Practice runs are left out of the gradebook.
- `\aicodeguidance` tells the AI which ideas matter in this activity. In group activities, instructions in it about accepting, rejecting or retries are ignored: the time planned for the section and the group's work decide when it goes on (see **Coaching in group activities**).
- `\aimode` turns praise for well-reasoned answers off (`no-positive`) or on (`positive`, the default), and can ask for a lighter check (`lenient`). Its values are comma-separated.
- A question may include its own `\aimode{...}`; it overrides the activity's setting for that question.
- `\retries` has no effect in group activities any more. It may stay in old activities.
- `\language{...}` sets the language that AI feedback and inline AI help must use. It is metadata and is hidden from students in the activity workspace. If omitted, English is used.
- `\section` is structural only.

---

## 2. Question Groups

```text
\questiongroup{Greedy Algorithms}
...
\endquestiongroup
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\questiongroup{...}` | Starts a group of related questions | `\questiongroup{Greedy Algorithms}` |
| `\endquestiongroup` | Ends the group | `\endquestiongroup` |

All answerable items (`\question`, `\textresponse`, code blocks, file blocks) must be inside a `\questiongroup`.

---

## 3. Questions and Responses

```text
\question{What is a greedy algorithm?}
\textresponse{4}
\endquestion
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\question{...}` | Begins a question | `\question{Explain Dijkstra’s algorithm.}` |
| `\question[2a]{...}` | The same, with the question's permanent name. The editor adds it; see below | `\question[2a]{Explain Dijkstra’s algorithm.}` |
| `\endquestion` | Ends the question (required) | `\endquestion` |
| `\responsemode{answer}` | Declares a normal answer question; optional because `answer` is the default | `\responsemode{answer}` |
| `\responsemode{questions}` | Declares a question-writing task where the student should submit questions instead of answers | `\responsemode{questions}` |
| `\textresponse{n}` | Student response box (n lines tall) | `\textresponse{5}` |
| `\sampleresponses{...}` | Sample instructor solution (hidden) | `\sampleresponses{Chooses a local optimum.}` |
| `\feedbackprompt{...}` | AI grading guidance | `\feedbackprompt{Encourage elaboration.}` |
| `\followupprompt{...}` | Optional AI follow-up hint | `\followupprompt{Why might greedy fail?}` |
| `\aimode{...}` | Overrides the activity's `\aimode` for this question | `\aimode{no-positive}` |
| `\multiplechoice{...}` | Begins a single-answer multiple-choice block; the optional value is its answer key | `\multiplechoice{Ottawa}` |
| `\multiplechoice{multiple}` | Begins an ungraded “select all that apply” survey block | `\multiplechoice{multiple}` |
| `\choice{value}` | Adds a choice to a multiple-choice block | `\choice{Writing code}` |
| `\questiontype{...}` | Optional research category for statistics; never changes behavior. One of `code_writing`, `code_reading`, `output_prediction`, `debugging`, `conceptual_explanation`, `application_problem_solving`, `reflection`, `other`. Untagged questions count as `unknown`. | `\questiontype{debugging}` |
| `\cognitivetag{...}` | Optional research category for the kind of thinking; never changes behavior. One of `conceptual`, `mechanistic`, `applied`, `evaluative`, `other`. | `\cognitivetag{applied}` |

Every `\question` must explicitly end with `\endquestion`.

### Question names

Each question has a permanent name, such as `2a`, written in brackets: `\question[2a]{...}`. Students' answers are stored under it, so a question can be moved, and others added or removed, without its answers ending up on another question.

- **You never have to write one.** New activities are named when they are created. An older activity is named when you open it in the editor, and the names are stored with your next save. A question you add gets a new name when you save.
- **Never change, remove or reuse a name.** A question with another name is a new question: earlier answers no longer belong to it.
- **Names say nothing about order.** After a move, `2a` can come after `2c`. Students always see questions numbered by position.
- Names are unique within an activity, not across activities.

Notes:

- If `\responsemode{...}` is omitted, the default is `answer`.
- Use `\responsemode{questions}` for prompts that ask students to list or write questions (for example, patient interview questions or follow-up questions).
- Use `\multiplechoice{multiple}` for a multi-select survey. It displays checkboxes, stores all selected choice texts, and has no automatic grading. Do not attach choice points or a `\score` block.

### Question type (research)

`\questiontype{...}` labels what a question mainly asks students to do, for the Research Statistics pages. It is optional, one line inside the question (conventionally just before `\endquestion`), and never changes what students see, how answers are judged, or question numbering. Untagged questions count as `unknown`.

| Value | Use when the student mainly has to |
|---|---|
| `code_writing` | Write or substantially change working code |
| `code_reading` | Trace or explain given code; make small edits or add prints to observe behavior |
| `output_prediction` | Say what given code will print or return |
| `debugging` | Find or fix a bug, or design tests that expose one |
| `conceptual_explanation` | Explain a general idea, rule, or trade-off |
| `application_problem_solving` | Apply an idea to a specific example or scenario |
| `reflection` | Think about their own or the team's learning or process |
| `other` | None of these (for example, setup steps) |

Tie-breakers:

- If writing working code is part of the answer, use `code_writing`.
- A specific worked example is `application_problem_solving`; the general case is `conceptual_explanation`.
- Content review in a Reflection section is still `conceptual_explanation`; questions about self, team, or process are `reflection`.
- Opinion surveys are `reflection` (about their learning) or `other`.

```text
\question{What does this loop print?}
\textresponse{2}
\questiontype{output_prediction}
\endquestion
```

### Coaching in group activities

When a group submits, the AI notes which ideas its answers have, lack or get
wrong. Fixed rules then choose what is said about each question. Nobody is
told "accepted" or "rejected", and there is no limit on tries.

- **Each question has its own note**, directly under it. Questions that need more
  work are highlighted ("Work on this one"); complete ones show "✓ Done".
- **Notes stay.** Earlier ones can be opened under the question, also after the
  group has gone on. While a group works on one question, the notes on the others
  do not change, and a complete answer that is left alone stays complete.

| The group's work | During the planned time | Planned time is up | Extra time is up |
|---|---|---|---|
| Has the main ideas | Goes on. If it was very fast, one question to talk about first. | Goes on | Goes on |
| Something missing or wrong | For each such question, one question or pointer at its most important gap | The same, more direct, and **Continue** appears | Goes on, with a review |
| Hardly tried | "Talk it over first" | The same, with **Continue** | Goes on, with a review |
| Small changes sent quickly | "Take a step back", no new hint | The same, with **Continue** | Goes on, with a review |
| Asks the AI something | An answer that does not give the solution away | The same, with **Continue** | Goes on, with a review |

- **The review** says what was good, then what was missing or wrong and what is
  right. Every unfinished question gets one when the group leaves it. The
  `\sampleresponses` text can be opened below it.
- **Time.** The minutes in `\section{Title}{10}` are shared equally among the
  section's question groups; time used by one shortens the later ones. Without
  minutes, a question group gets five. Extra time is 10% more, at least one
  minute. The clock stops while the activity is paused, and when nobody has done
  anything for five minutes. Nobody is moved on while typing.
- **What helps the AI most:** a `\sampleresponses` answer that holds the main
  ideas, and a `\feedbackprompt` that names them.
- `\followupprompt{none}` or `\feedbackprompt{none}` keeps the AI out of a question.

`\aimode` is a comma-separated list. It may appear once in the preamble and once
in a `\question`; the question's own setting wins.

| Value | Meaning |
|-------|---------|
| `positive` | Default. An answer that is well reasoned, or that the group improved, gets one short sentence about what was good. |
| `no-positive` | A complete answer goes on without a remark. The review of unfinished work is still shown. |
| `lenient` | Only the single most central idea of each question is needed. |
| `brief` | Has no effect any more: replies are always short. |

```text
\title{Variables}
\aimode{no-positive}
\section{Assignment}{8}

\questiongroup{Storing values}
\question{What is an assignment statement?}
\textresponse{3}
\sampleresponses{It stores a value in a variable.}
\feedbackprompt{The main idea is that a value is stored under a name.}
\endquestion
\endquestiongroup
```

---

## 3A. Inline AI Help Blocks

```text
\ai{explain}
\aititle{AI Coach}
\aiprompt{Ask the AI for help understanding what this code does.}
\aiguardrail{Help the student reason about the code without giving away the whole worksheet answer.}
\aicontext{current-question,current-code,student-response}
\aiinput{5}
\endai
```

`\\ai` is a standalone learning-tool block placed directly inside a
`\\questiongroup`. It is not a question, creates no student response, and is
never included in scoring or retry evaluation. Existing `\\ai` blocks inside
questions remain supported for compatibility, but new activities should place
them between questions.

| Syntax | Description | Example |
|--------|-------------|---------|
| `\ai{mode}` | Starts an inline AI help block | `\ai{explain}` |
| `\aimodel{model}` | Model for this AI interaction (optional); defaults to the server's default AI block model | `\aimodel{gpt-4o-mini}` |
| `\aititle{...}` | Visible card title | `\aititle{AI Coach}` |
| `\aiprompt{...}` | Student-facing instructions | `\aiprompt{Ask the AI for help interpreting the loop.}` |
| `\aiguardrail{...}` | Creator-facing AI restriction / scope | `\aiguardrail{Guide the student but do not provide the final worksheet answer.}` |
| `\aicontext{...}` | Comma-separated context sources | `\aicontext{current-question,current-code}` |
| `\aiinput{n}` | Student input box height (minimum 2) | `\aiinput{5}` |
| `\endai` | Ends the AI help block | `\endai` |

### Supported Initial Modes

- `explain`
- `critique`
- `testgen`
- `generate`

### Supported Models

- The models an AI block may use are set on the server (`AI_BLOCK_MODELS` in `server/.env`); the first is the default. The editor's AI Model menu lists them.
- Leave out `\aimodel` to use the default. This is recommended: models are retired over time, and the default is updated on the server.
- Any `\aimodel` value not in the server's list (for example a retired model) safely falls back to the default.

### Supported Initial Context Sources

- `current-question`
- `current-code`
- `student-response`
- `nearby-text`

### Example

```text
\questiongroup{Tracing a loop}
\question{What does this loop do?}
\textresponse{4}

\python
for i in range(5):
    print(i * 2)
\endpython
\endquestion

\ai{explain}
\aititle{AI Coach}
\aiprompt{If you are unsure, ask the AI for help understanding the loop.}
\aiguardrail{Explain the behavior of the code and guide the student toward the pattern. Do not give away broader worksheet answers.}
\aicontext{current-question,current-code,student-response}
\aiinput{5}
\endai
\endquestiongroup
```

---

## 4. Info Bubbles

```text
\info{target,seconds}{message}
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\info{target,seconds}{message}` | Short contextual help bubble rendered as a transient overlay near the target | `\info{textresponse,10}{The active student types here.}` |

### Supported Targets

- `questiongroup`
- `question`
- `textresponse`
- `coderesponse`
- `submitbutton`
- `aifeedback`

### Behavior

- `seconds` controls how long the bubble remains visible.
- The bubble fades in after a short delay and overlays the activity rather than taking up inline space.
- If `seconds` is missing or invalid, the bubble defaults to 8 seconds.
- Keep messages very short when possible, ideally about 5-12 words.
- The runtime may show only one bubble at a time and will favor action-oriented targets over section headings.
- Avoid long instructions or rubrics in `\info`; keep it as a short coach mark.
- The message supports the same limited safe inline formatting as the rest of the markup parser.
- Bubbles are dismissible with a close button.
- `textresponse` and `coderesponse` bubbles dismiss when the student starts typing.
- Repeated target types may only appear once per page session.
- Bubbles are local UI state only and can reappear after refresh.

### First-Draft Limitations

- Dismissed state is not saved anywhere.
- Placement is intentionally simple and may be approximate for some targets.
- `submitbutton` bubbles are shown near submit controls in run mode; in preview they may appear near the related group/question area.
- Top-level global infos outside a `\questiongroup` are ignored.

### Examples

```text
\questiongroup{Exploration}
\info{questiongroup,8}{This section is collaborative. One student types while others observe and discuss.}
...
\endquestiongroup
```

```text
\question{What does this program print?}
\info{question,5}{Read the code carefully before answering.}
\textresponse{4}
\info{textresponse,10}{The active student types here. Observers see the answer update live.}
\feedbackprompt{Check whether the student explained both the variable update and the final printed value.}
\info{aifeedback,10}{This AI feedback is meant to guide revision before continuing.}
\endquestion
```

---

## 5. Scoring Blocks (Assessment Mode)

```text
\score{6,response}
6: Clear, correct explanation with example
3-5: Mostly correct
1-2: Partial understanding
0: Incorrect or missing
\endscore
```

### Scoring Syntax

| Syntax | Description | Example |
|--------|-------------|---------|
| `\score{points,type}` | Begins grading rubric | `\score{5,response}` |
| `\endscore` | Ends scoring block | `\endscore` |
| `\score{points,type}{rubric}` | The same with the rubric in braces, without `\endscore` | `\score{1,response}{1: names the loop}` |

### Meaning of `type`

| Type | Meaning | Example |
|------|---------|---------|
| `response` | Written answer | `\score{6,response}` |
| `code` | Student-written code | `\score{10,code}` |
| `output` | Program output | `\score{4,output}` |
| custom | Custom metadata | `\score{5,analysis}` |

Scoring is controlled only by `\score{}` blocks.

---

## 6. Lists

```text
\begin{itemize}
\item First item
\item Second item
\end{itemize}

\begin{enumerate}
\item Step one
\item Step two
\end{enumerate}
```

Nested lists are discouraged in current sheet rendering.

---

## 7. Text Formatting

| Syntax | Description | Example |
|--------|-------------|---------|
| `\text{...}` | Paragraph | `\text{This is a paragraph.}` |
| `\textbf{...}` | Bold text | `\textbf{Important}` |
| `\textit{...}` | Italic text | `\textit{Optional}` |

---

## 8. Tables

```text
\table{Example Table}
\row Name & Age & Major
\row Alice & 20 & \tresponse
\row Bob & 21 & Computer Science
\endtable
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\table{caption}` | Begins table | `\table{Student Data}` |
| `\row ...` | Defines row (cells separated by `&`) | `\row Alice & 20 & CS` |
| `\endtable` | Ends table | `\endtable` |
| `\tresponse` | Editable cell marker | `\row Alice & 20 & \tresponse` |

---

## 9. Code Blocks

### Python

Supports optional timeout: `\python{50000}`

```text
\python
# code here
\endpython
```

### Python Remote

Runs on the server with the same file-handling pattern as C++.

Supports optional timeout: `\pythonremote{50000}`

```text
\pythonremote
import pandas as pd
\endpythonremote
```

Supports an optional include list with `imports=`. It fills the block's
**Included files for run** box, so only the listed `.py` files are sent with the
run. Non-`.py` files (such as `.json` or `.txt` data) are always sent.

```text
\pythonremote{50000, imports=pet.py}
from pet import Pet
print(Pet("Fluffy").status())
\endpythonremote
```

- Separate multiple files with semicolons: `imports=pet.py;utils.py`. A comma
  ends the list, so `imports=pet.py, utils.py` includes only `pet.py`.
- Put the timeout first if you give one: `\pythonremote{50000, imports=pet.py}`.
- If the include list is empty, **every** file is sent. The block's code runs as
  `main.py`, so an activity file named `main.py` replaces the block's code and
  runs instead. In activities with a `main.py`, give every `\pythonremote` block
  an include list that leaves `main.py` out.
- To run the student's `main.py` itself, include it:
  `\pythonremote{50000, imports=pet.py;main.py}`.

### C++

Supports optional timeout: `\cpp{50000}`

```text
\cpp
#include <iostream>
int main() { }
\endcpp
```

### Files

Files are available to C++ and remote Python code when it runs. They are shown with
syntax highlighting chosen from the extension (`.h`, `.hpp`, `.cpp`, `.cc` as C++,
`.py` as Python, anything else as plain text). Editable files have an **Edit File** button.

```text
\file{numbers.txt, readonly}
4
-1
\endfile

\file{LinkedList.h}
// Editable: saved as the student's work.
\endfile
```

| Option | Group activities | Tests and assignments |
|--------|------------------|-----------------------|
| *(none)* | Only the active student edits. Teammates see edits live and can switch to **Local Sandbox**, like code cells. Saved when the group submits, reloaded on return, and visible to the instructor and the AI code check. | Each student's copy is saved with the submission. |
| `readonly` | Nobody can edit. | Nobody can edit. |

`shared` is still accepted in older activities but no longer changes anything.
Editable file names may use only letters, digits, `.`, `_`, and `-`; a file with
any other name is not saved.

---

## 10. Python Turtle

Supports window size + timeout:

```text
\pythonturtle{900x600,50000}
# turtle code here
\endpythonturtle
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\pythonturtle{WxH,timeout}` | Turtle window size + timeout | `\pythonturtle{900x600,50000}` |
| `\endpythonturtle` | Ends turtle block | `\endpythonturtle` |

---

## 11. Images

```text
\image{URL}
\image{URL}{Caption}
\image{URL}{Caption}{50%}
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\image{URL}` | Image only | `\image{https://...}` |
| `\image{URL}{Caption}` | Image with caption | `\image{...}{Example}` |
| `\image{URL}{Caption}{Width}` | Image with width | `\image{...}{Example}{50%}` |

---

## 12. Hyperlinks

```text
\link{URL}{Text}
```

| Syntax | Description | Example |
|--------|-------------|---------|
| `\link{URL}{Text}` | Hyperlink | `\link{https://...}{Read more}` |

---

## Core Design Principles

1. All interactive content must be inside `\questiongroup`.
2. Every `\question` must end with `\endquestion`.
3. Learning tags never grade.
4. Grading is controlled only by `\score{}`.
5. AI must respond only to what students actually submit.
6. No scope creep beyond stated requirements.
7. Python Turtle is a first-class execution environment.
