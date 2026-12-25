import React from 'react';
import { Badge, Form } from 'react-bootstrap';
import { modelOptionLabel, usageText, monthText } from '../utils/aiUsage';

/**
 * The AI model for an activity, and (with showUsage) what the AI has used.
 * `ai` is the result of useAiModel. Tests and assignments (`graded`) are all
 * graded by one model, so theirs is shown but cannot be changed.
 */
export default function AiModelBar({ ai, graded = false, showUsage = false }) {
  const { data, saving, message, choose } = ai;
  if (!data) return null;

  const { month, usage, fallbackModel } = data;
  const usedUp = month?.state === 'used_up';
  const showMenu = !graded && data.canChange;

  return (
    <div className="d-flex align-items-center gap-3 flex-wrap small" aria-label="AI model and use">
      {showMenu ? (
        <div className="d-flex align-items-center gap-2">
          <Form.Label htmlFor="ai-model" className="mb-0 fw-semibold">AI model</Form.Label>
          <Form.Select
            id="ai-model"
            size="sm"
            style={{ width: 'auto' }}
            value={data.model.model}
            disabled={saving}
            onChange={(e) => choose(e.target.value)}
          >
            {data.choices.map((choice) => (
              <option key={choice.model} value={choice.model}>
                {modelOptionLabel(choice)}{choice.model === data.defaultModel ? ' (default)' : ''}
              </option>
            ))}
          </Form.Select>
        </div>
      ) : (
        <span>
          <span className="fw-semibold">AI model</span>{' '}
          {graded ? `${data.gradingModel.label} (the same for all grading)` : data.model.label}
        </span>
      )}

      {showUsage && usage.available ? (
        <span title="Estimated from list prices. Counts every AI call in this activity.">{usageText(usage.total)}</span>
      ) : null}

      {showUsage && month && usage.available ? (
        <span className="text-muted" title="Estimated AI cost of the whole server this month">
          {monthText(month)}{' '}
          {month.state === 'warning' ? <Badge bg="warning" text="dark">Budget nearly used</Badge> : null}
          {usedUp ? <Badge bg="danger">Budget used up</Badge> : null}
        </span>
      ) : null}

      {usedUp && fallbackModel && !graded && fallbackModel.model !== data.model.model ? (
        <span className="text-danger">Groups are getting {fallbackModel.label} until next month.</span>
      ) : null}

      {message ? (
        <span role="status" className={message.ok ? 'text-success' : 'text-danger'}>{message.text}</span>
      ) : null}
    </div>
  );
}
