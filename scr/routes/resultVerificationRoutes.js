const express = require("express");
const router = express.Router();

const {
  verifyOfficialResult,
} = require("../controllers/resultVerificationController");

const { verifyLimiter } = require("../middleware/rateLimiter");

/*
 * Public verification of an official student result document.
 * No student or admin login is required.
 * Requests are rate-limited to reduce automated enumeration.
 */
router.get("/verify-result/:code", verifyLimiter, verifyOfficialResult);

module.exports = router;
