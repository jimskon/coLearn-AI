# coLearn-AI / POGIL Markup Language Cheat Sheet

Full Specification

---

## Overview

This markup defines how to author interactive activities for coLearn-AI.

The system supports:

- Collaborative learning mode (AI-guided)
- Test / quiz mode (graded)
- Demo mode (try things out alone: no feedback or grade, and the work is saved)
- Runnable Python blocks (with optional timeout)
- Runnable Python Remote blocks (with optional timeout)
- Runnable C++ blocks (with optional timeout)
- Runnable Python Turtle blocks (with window size + timeout)
- Read-only Python and C++ display blocks for examples that should be shown but not edited or run
- Editable and readonly file blocks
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
| `\language{...}` | Required language for AI feedback and inline AI help | `\language{Swedish}` |
| `\mode{group}` | Normal in-class group activity. This is also the default when no mode is set. | `\mode{group}` |
| `\mode{assignment}` | Project-style lab assignment mode. Every milestone is visible, work is saved as a draft, and students submit the complete lab once at the end. | `\mode{assignment}` |
| `\mode{test}` | Graded assessment mode. Same behavior as `\test`. | `\mode{test}` |
| `\mode{demo}` | Demonstration and exploration mode. Each student works alone, moves on with a **Next** button, and gets no feedback or grade. Needs no setting up. | `\mode{demo}` |
| `\test` | Marks activity as graded assessment | `\test` |
| `\section{...}` | Structural heading (non-interactive) | `\section{Introduction}` |

Notes:

- If no mode is set, the activity runs as `\mode{group}`.
- `\mode{group}` is the normal collaborative activity mode: each question group must be submitted before the next one opens.
- `\mode{assignment}` is for project-style lab assignments. It is a good fit for milestone-based work, code building, and revision over time. All question groups remain visible, AI coaching can be used while drafting, and there is one final **Submit Lab** action rather than a submit button for each group. After submission, scored questions show a preliminary grade and feedback until the instructor marks the lab reviewed. It usually skips the section structure unless the creator explicitly wants sections.
- `\mode{test}` switches the activity into grading mode. `\test` is still supported as a legacy alias.
- `\mode{demo}` is for showing something in class and letting students try it. Students can open it without groups being set up. Question groups open one at a time with a **Next** button, and each student's answers and code are saved so they can come back to them. `\mode{playground}` is an older name for the same mode and still works.
- `\aicodeguidance` controls follow-ups, scope restrictions, checker tolerance, etc.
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
| `\multiplechoice{...}` | Begins a multiple-choice block; the optional value is the legacy answer key | `\multiplechoice{Ottawa}` |
| `\multiplechoice{multiple}` | Begins an ungraded “select all that apply” survey block | `\multiplechoice{multiple}` |
| `\choice{value}{points}` | A multiple-choice option with optional test-mode points | `\choice{Ottawa}{2}` |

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
- In test mode, include an explicit `\score{points,type}` rubric block for every question that is not self-scoring multiple choice. Use only `response`, `code`, and `output` as score types.
- Scoring rubrics are documented in Section 5 below. A `\score{points,type}` block gives the grader the points possible and the grading category for a question.
- A blank `\multiplechoice{}` with unscored `\choice{...}` entries is a survey and remains ungraded. For self-scoring multiple choice (including partial credit), put points on every choice, such as `\choice{Partly correct}{1}`. The highest choice value becomes the question total; do not also add a `\score{...,response}` block.
- Use `\multiplechoice{multiple}` when students may select more than one survey answer. It displays checkboxes, saves the selected choice texts together, and is never automatically graded. Do not add choice points or a `\score` block.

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

Multiple-choice questions also use `response`; do not invent a separate `choice` score type.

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

### Python Display

Use this when you want to show Python code without letting students edit or run it.

```text
\pythondisplay
# read-only example code
\endpythondisplay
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

### C++ Display

Use this when you want to show C++ code without letting students edit or run it.

```text
\cppdisplay
#include <iostream>
int main() { }
\endcppdisplay
```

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
