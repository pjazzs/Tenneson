const mongoose = require("mongoose");
const asyncHandler = require("express-async-handler");

const AcademicSession = require("../models/AcademicSession");
const Result = require("../models/Result");
const SubjectResultResponsibility = require("../models/SubjectResultResponsibility");
const SubjectResultSubmission = require("../models/SubjectResultSubmission");

// ===============================
// Constants and Helpers
// ===============================

const ALLOWED_TERM_KEYS = new Set(["first", "second", "third"]);

const DATE_FIELDS = [
  "startDate",
  "endDate",
  "closingDate",
  "resumptionDate",
];

const isPlainObject = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const createValidationError = (message) => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};

const normalizeDate = (value, fieldName) => {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  if (typeof value !== "string" && !(value instanceof Date)) {
    throw createValidationError(`${fieldName} must be a valid date.`);
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw createValidationError(`${fieldName} must be a valid date.`);
  }

  return date;
};

const validateTermDates = (term) => {
  const { startDate, endDate, closingDate, resumptionDate } = term;

  if (startDate && endDate && startDate > endDate) {
    throw createValidationError(
      `Start date cannot be after end date for the ${term.key} term.`,
    );
  }

  if (
    closingDate &&
    resumptionDate &&
    resumptionDate < closingDate
  ) {
    throw createValidationError(
      `Resumption date cannot be before closing date for the ${term.key} term.`,
    );
  }
};

const normalizeTerms = (terms) => {
  if (terms === undefined) {
    return undefined;
  }

  if (!Array.isArray(terms)) {
    throw createValidationError("Terms must be an array.");
  }

  const seenKeys = new Set();

  return terms.map((term, index) => {
    if (!isPlainObject(term)) {
      throw createValidationError(
        `Term at index ${index} must be an object.`,
      );
    }

    if (!ALLOWED_TERM_KEYS.has(term.key)) {
      throw createValidationError(
        `Term at index ${index} has an invalid key. Expected first, second, or third.`,
      );
    }

    if (seenKeys.has(term.key)) {
      throw createValidationError(`Duplicate term key: ${term.key}.`);
    }

    seenKeys.add(term.key);

    const normalizedTerm = {
      key: term.key,
    };

    if (term.name !== undefined) {
      normalizedTerm.name = term.name;
    }

    if (term.isActive !== undefined) {
      if (typeof term.isActive !== "boolean") {
        throw createValidationError(
          `isActive for ${term.key} term must be true or false.`,
        );
      }

      normalizedTerm.isActive = term.isActive;
    }

    for (const field of DATE_FIELDS) {
      if (term[field] !== undefined) {
        normalizedTerm[field] = normalizeDate(
          term[field],
          `${field} for ${term.key} term`,
        );
      }
    }

    validateTermDates(normalizedTerm);

    return normalizedTerm;
  });
};

const validateRequestBody = (body) => isPlainObject(body);

// ===============================
// Check Whether a Term Is In Use
// ===============================

const isTermInUse = async (academicSessionId, term) => {
  const filter = {
    academicSession: academicSessionId,
    term,
  };

  const [resultCount, responsibilityCount, submissionCount] =
    await Promise.all([
      Result.countDocuments(filter),
      SubjectResultResponsibility.countDocuments(filter),
      SubjectResultSubmission.countDocuments(filter),
    ]);

  return (
    resultCount > 0 ||
    responsibilityCount > 0 ||
    submissionCount > 0
  );
};

const findRemovedTerms = (existingTerms, newTerms) => {
  const newTermKeys = new Set(newTerms.map((term) => term.key));

  return existingTerms
    .map((term) => term.key)
    .filter((key) => !newTermKeys.has(key));
};

// ===============================
// Get All Academic Sessions
// ===============================

exports.getAcademicSessions = asyncHandler(async (req, res) => {
  const { active } = req.query;

  if (
    active !== undefined &&
    active !== "true" &&
    active !== "false"
  ) {
    return res.status(400).json({
      success: false,
      message: "active must be true or false.",
    });
  }

  const filter = {};

  if (active === "true") {
    filter.isActive = true;
  }

  if (active === "false") {
    filter.isActive = false;
  }

  const academicSessions = await AcademicSession.find(filter)
    .sort({ name: -1 })
    .lean();

  return res.status(200).json({
    success: true,
    count: academicSessions.length,
    academicSessions,
  });
});

// ===============================
// Get Single Academic Session
// ===============================

exports.getAcademicSession = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid academic session ID.",
    });
  }

  const academicSession = await AcademicSession.findById(id).lean();

  if (!academicSession) {
    return res.status(404).json({
      success: false,
      message: "Academic session not found.",
    });
  }

  return res.status(200).json({
    success: true,
    academicSession,
  });
});

// ===============================
// Create Academic Session
// ===============================

exports.createAcademicSession = asyncHandler(async (req, res) => {
  if (!validateRequestBody(req.body)) {
    return res.status(400).json({
      success: false,
      message: "Request body must be a valid object.",
    });
  }

  const { name, terms, isActive } = req.body;

  if (typeof name !== "string" || !name.trim()) {
    return res.status(400).json({
      success: false,
      message: "Academic session name is required.",
    });
  }

  if (isActive !== undefined && typeof isActive !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "isActive must be true or false.",
    });
  }

  let normalizedTerms;

  try {
    normalizedTerms = normalizeTerms(terms);
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      message: error.message,
    });
  }

  try {
    const academicSession = await AcademicSession.create({
      name: name.trim(),
      ...(normalizedTerms !== undefined
        ? { terms: normalizedTerms }
        : {}),
      ...(isActive !== undefined ? { isActive } : {}),
    });

    return res.status(201).json({
      success: true,
      message: "Academic session created successfully.",
      academicSession,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "An academic session with this name already exists.",
      });
    }

    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    throw error;
  }
});

// ===============================
// Update Academic Session
// ===============================

exports.updateAcademicSession = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid academic session ID.",
    });
  }

  if (!validateRequestBody(req.body)) {
    return res.status(400).json({
      success: false,
      message: "Request body must be a valid object.",
    });
  }

  const academicSession = await AcademicSession.findById(id);

  if (!academicSession) {
    return res.status(404).json({
      success: false,
      message: "Academic session not found.",
    });
  }

  const { name, terms, isActive } = req.body;

  // Validate name.

  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: "Academic session name cannot be empty.",
      });
    }

    academicSession.name = name.trim();
  }

  // Validate active status.

  if (isActive !== undefined) {
    if (typeof isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isActive must be true or false.",
      });
    }

    academicSession.isActive = isActive;
  }

  // Normalize and validate terms.

  if (terms !== undefined) {
    let normalizedTerms;

    try {
      normalizedTerms = normalizeTerms(terms);
    } catch (error) {
      return res.status(error.statusCode || 400).json({
        success: false,
        message: error.message,
      });
    }

    // Prevent removal of terms referenced by existing records.

    const removedTerms = findRemovedTerms(
      academicSession.terms || [],
      normalizedTerms,
    );

    for (const term of removedTerms) {
      const inUse = await isTermInUse(academicSession._id, term);

      if (inUse) {
        return res.status(409).json({
          success: false,
          message: `The ${term} term cannot be removed because existing results, teacher responsibilities, or subject submissions reference it.`,
        });
      }
    }

    academicSession.terms = normalizedTerms;
  }

  // Save changes.

  try {
    await academicSession.save();

    return res.status(200).json({
      success: true,
      message: "Academic session updated successfully.",
      academicSession,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "An academic session with this name already exists.",
      });
    }

    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    throw error;
  }
});
