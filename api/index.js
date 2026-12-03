'use strict';
// The Vercel entry: vercel.json sends every request here, and LaneMap's Express app answers it (see app/vercel.js).
module.exports = require('../app/vercel.js').createVercelHandler();
