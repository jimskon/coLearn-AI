'use strict';

// Pages loaded before version 2.7 check answers one by one with routes the
// current page no longer uses. Judging them by the old rules would let a group
// go on without the coaching the others get, so they are asked to reload.

const OLD_CHECKS = /^\/evaluate-(response|code|python-code|cpp-code)\/?$/;
const MESSAGE = 'coLearn-AI has been updated since this page was opened. Reload the page to go on; your saved answers will still be there.';

function outdatedPage(req, res, next) {
  // Without a login the router answers, as for every other route.
  if (req.method !== 'POST' || !req.user || !OLD_CHECKS.test(req.path)) { next(); return; }
  res.json({ accepted: false, decision: 'revise', canContinue: false, feedback: MESSAGE });
}

module.exports = { outdatedPage, MESSAGE };
