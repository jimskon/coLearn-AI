import React, { useEffect, useState } from 'react';
import { Button, Form, Modal } from 'react-bootstrap';
import SettingNote from './SettingNote';
import {
  readActivitySettings, readAiMode, settingProblem, writeActivitySettings, writeAiMode,
} from '../../utils/activitySettings';

const MODES = [
  ['group', 'Group activity'],
  ['test', 'Test'],
  ['assignment', 'Lab assignment'],
  ['practice', 'Practice test'],
  ['demo', 'Demo'],
  ['playground', 'Playground'],
];

/** The settings of the whole activity, read from and written to its markup. */
export default function ActivitySettingsModal({ show, onHide, sourceText, defaultLanguage, readOnly, onApply }) {
  const [draft, setDraft] = useState(() => readActivitySettings(sourceText));
  useEffect(() => { if (show) setDraft(readActivitySettings(sourceText)); }, [show, sourceText]);

  const set = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }));
  const ai = readAiMode(draft.aiMode);
  const isGroup = draft.mode === 'group';
  const next = writeActivitySettings(sourceText, draft);
  const problems = Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, settingProblem(value)]));
  const modes = MODES.some(([value]) => value === draft.mode) ? MODES : [...MODES, [draft.mode, draft.mode]];

  const problem = (key) => (problems[key] ? <div className="small text-danger">{problems[key]}</div> : null);

  return (
    <Modal show={show} onHide={onHide} centered scrollable>
      <Modal.Header closeButton>
        <Modal.Title>Activity settings</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <p className="text-muted small">
          These apply to the whole activity. For one question or question group, click it in the
          preview and use the panel beside it.
        </p>
        <fieldset disabled={readOnly}>
          <Form.Group className="mb-3" controlId="setting-mode">
            <Form.Label>Activity type</Form.Label>
            <Form.Select value={draft.mode} onChange={(event) => set('mode', event.target.value)}>
              {modes.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Form.Select>
            <SettingNote tag="mode">
              Default: Group activity. Best chosen before students start; it changes how their page works.
            </SettingNote>
          </Form.Group>

          <Form.Group className="mb-3" controlId="setting-language">
            <Form.Label>Language</Form.Label>
            <Form.Control
              value={draft.language}
              placeholder={defaultLanguage}
              onChange={(event) => set('language', event.target.value)}
            />
            {problem('language')}
            <SettingNote tag="language">The language the AI writes in. Default: {defaultLanguage}.</SettingNote>
          </Form.Group>

          <Form.Group className="mb-3" controlId="setting-level">
            <Form.Label>Student level</Form.Label>
            <Form.Control
              value={draft.studentLevel}
              placeholder="First year college"
              onChange={(event) => set('studentLevel', event.target.value)}
            />
            {problem('studentLevel')}
            <SettingNote tag="studentlevel">Tells the AI how much to expect. Default: not set.</SettingNote>
          </Form.Group>

          <Form.Group className="mb-3" controlId="setting-context">
            <Form.Label>Activity context</Form.Label>
            <Form.Control
              as="textarea"
              rows={3}
              value={draft.activityContext}
              onChange={(event) => set('activityContext', event.target.value)}
            />
            {problem('activityContext')}
            <SettingNote tag="activitycontext">
              What the activity is about. Students see it at the top, and the AI reads it. Default: not set.
            </SettingNote>
          </Form.Group>

          <Form.Group className="mb-3" controlId="setting-guidance">
            <Form.Label>Guidance for the AI</Form.Label>
            <Form.Control
              as="textarea"
              rows={4}
              value={draft.aiCodeGuidance}
              onChange={(event) => set('aiCodeGuidance', event.target.value)}
            />
            {problem('aiCodeGuidance')}
            <SettingNote tag="aicodeguidance">
              What matters in this activity, such as which ideas or coding style to look for. Default: not set.
            </SettingNote>
          </Form.Group>

          <div className="border-top pt-3">
            <div className="fw-semibold mb-2">Feedback in group activities</div>
            {isGroup ? null : (
              <div className="small text-muted mb-2">These two are used only in group activities.</div>
            )}
            <Form.Check
              className="mb-2"
              type="switch"
              id="setting-praise"
              disabled={!isGroup}
              label="Praise well-reasoned answers"
              checked={ai.praise !== 'off'}
              onChange={(event) => set('aiMode', writeAiMode(draft.aiMode, { praise: event.target.checked ? '' : 'off' }))}
            />
            <SettingNote tag="aimode{no-positive}">
              On: one short sentence about what was good. Off: a complete answer goes on without a remark. Default: on.
            </SettingNote>
            <Form.Check
              className="mt-3 mb-2"
              type="switch"
              id="setting-lenient"
              disabled={!isGroup}
              label="Lighter check"
              checked={ai.lenient}
              onChange={(event) => set('aiMode', writeAiMode(draft.aiMode, { lenient: event.target.checked }))}
            />
            <SettingNote tag="aimode{lenient}">
              Only the most central idea of each question is needed. Default: off.
            </SettingNote>
          </div>
        </fieldset>
      </Modal.Body>
      <Modal.Footer className="flex-nowrap">
        <span className="small text-muted me-auto">Apply changes only this browser&apos;s copy; use Save after it.</span>
        <Button variant="secondary" onClick={onHide}>Close</Button>
        <Button
          disabled={readOnly || next === sourceText || Object.values(problems).some(Boolean)}
          onClick={() => { onHide(); onApply(next); }}
        >
          Apply
        </Button>
      </Modal.Footer>
    </Modal>
  );
}
