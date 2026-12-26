import React from 'react';
import { Form } from 'react-bootstrap';

/** The line under a setting: what it does, and the tag it writes. */
export default function SettingNote({ tag, children }) {
  return (
    <Form.Text className="d-block text-muted">
      {children}
      {tag ? <span className="ms-1" style={{ whiteSpace: 'nowrap' }}>Tag: <code>{`\\${tag}`}</code></span> : null}
    </Form.Text>
  );
}
