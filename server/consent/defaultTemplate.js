'use strict';

// The built-in consent form: the coLearn-AI collaboration study's consent
// (IRB Attachment B). Instructors can upload a different form per activity.
// Placeholders: {{student_name}}, {{study_id}}, {{course}}.
const DEFAULT_TEMPLATE_NAME = 'Built-in consent form (coLearn-AI collaboration study)';

const DEFAULT_TEMPLATE_HTML = `
<h1>Consent to Take Part in a Research Study</h1>
<p class="consent-ids"><strong>Student:</strong> {{student_name}} &nbsp;&nbsp;·&nbsp;&nbsp; <strong>Study ID:</strong> {{study_id}} &nbsp;&nbsp;·&nbsp;&nbsp; {{course}}</p>
<p><strong>Study:</strong> Beyond the AI Tutor: How Students Work Together with coLearn-AI</p>
<p><strong>Researchers:</strong> Professor James Skon, Kenyon College, with Dr. Catharina Odensjö Forsberg and Dr. Sophie Curbo, Karolinska Institutet, Sweden. This form is given to you by Professor Iris Howley, who has no role in your course.</p>

<h2>Why we are doing this study</h2>
<p>This term you have worked in groups on coLearn-AI, where group members take turns writing answers and an AI responds with questions rather than giving the answer away. We want to learn whether this kind of AI support helps students take part, reason, and revise their thinking, or whether some students end up doing most of the work. Students in a dental hygiene program at Karolinska Institutet in Stockholm used the same platform and answered the same questions, and we will compare the two groups. The results will be presented at an engineering education conference in 2027 and may later appear in a journal.</p>

<h2>What taking part involves</h2>
<p>Taking part asks nothing new of you in class. You are asked to agree to two things, and you may agree to either one, both, or neither.</p>
<p>First, we would like to use the records that coLearn-AI has already kept of your group activities this term: the answers your group wrote, the AI’s feedback, how many tries each question took, how long each step took, and whose turn it was. These records were made for teaching; they will be used for research only if you agree.</p>
<p>Second, we would like you to fill out a short paper questionnaire today, which takes about ten minutes. It asks how you experienced the group work and the AI guidance. You may skip any question.</p>

<h2>How your privacy is protected</h2>
<p>Your name will not appear anywhere in the research data. Instead, coLearn-AI gives each student a random study ID; yours is printed at the top of this form. The same ID is printed on your questionnaire and replaces your name in the activity records. This lets us connect your questionnaire answers with your group’s activity without knowing who you are. Please do not write your name on the questionnaire.</p>
<p>We want to be open about one point. The study IDs are created from your course account using a secret key kept on the coLearn-AI server, and only Professor Skon has access to that server. In principle the key could be used to work out whose ID is whose. Professor Skon will not do this, and he will not see any consent form or questionnaire until after final grades are posted. Once the data has been put together, after 20 January 2027, the key will be destroyed, and from then on no one — including Professor Skon — will be able to connect a study ID to a name.</p>
<p>Before anything is analyzed, any names or personal details that appear in typed answers are removed. Some of the work of sorting answers into categories may be assisted by an AI tool, but it only ever sees text without names. Results will be reported as totals and averages for the whole class; short quotations may be used only when they cannot identify anyone. Our colleagues in Sweden will see only data labelled with study IDs, never names. We do not collect your gender, race, age, major, or any other personal information.</p>

<h2>Risks and benefits</h2>
<p>The risks are no greater than those of everyday coursework. The main risk is that someone could learn what you wrote, and the steps above are designed to prevent that. Because Professor Skon is your instructor, you might feel some pressure to agree; that is why Professor Howley is handling this form and why he will not know your choice until grades are in. There is no direct benefit to you, though you may find it useful to reflect on how you work in groups and use AI, and your answers may help improve the course for future students.</p>

<h2>Your participation is voluntary</h2>
<p>Whether or not you take part will not affect your grade in any way, and no credit is given. Everyone in the class does the same activities either way. You may change your mind: to withdraw, email Professor Howley at [Howley’s email] before 20 January 2027, and your records and questionnaire will be removed. After that date the key linking IDs to names will have been destroyed, so we will no longer be able to find your data to remove it.</p>
<p>You must be 18 or older to take part.</p>

<h2>Questions</h2>
<p>If you have questions about the study, contact Professor James Skon (skonjp@kenyon.edu) or Professor Iris Howley ([Howley’s email]). If you have questions about your rights as a participant, contact the Kenyon College Institutional Review Board at IRB@kenyon.edu.</p>

<h2>Your choices</h2>
<p>Please tick each statement you agree with:</p>
<p>☐ &nbsp;I agree that my coLearn-AI activity records from this term may be used in this study.</p>
<p>☐ &nbsp;I agree that my answers to the questionnaire may be used in this study.</p>
<p>☐ &nbsp;I am 18 years of age or older.</p>
<p>☐ &nbsp;I do not wish to take part.</p>
<p style="margin-top:2em">Signature ________________________________________ &nbsp;&nbsp; Date ________________</p>
<p><em>Please place this form in Envelope 1, whether or not you have signed it.</em></p>
`.trim();

module.exports = { DEFAULT_TEMPLATE_NAME, DEFAULT_TEMPLATE_HTML };
