const fs = require('fs');
const path = require('path');
const express = require('express');
const { getRuntimeFeatureConfig } = require('../utils/runtimeFeatures');

const router = express.Router();

router.get('/config', (_req, res) => {
  res.json(getRuntimeFeatureConfig());
});

// Read once: the running server keeps its version when the files are replaced.
const version = fs.readFileSync(path.join(__dirname, '../../VERSION'), 'utf8').trim();

// Open pages compare this with their own version (client/src/components/NewVersion.jsx).
router.get('/version', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ version });
});

module.exports = router;
