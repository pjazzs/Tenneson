const asyncHandler = require("express-async-handler");
const mongoose = require("mongoose");

const Student = require("../models/student");
const AcademicSession = require("../models/AcademicSession");
const Subject = require("../models/Subject");
const Result = require("../models/Result");
const Promotion = require("../models/Promotion");

const {
  calculateResult,
  validateAttendance,
} = require("../services/resultCalculationService");

const createAuditLog = require("../utils/createAuditLog");
const logActivity = require("../utils/logActivity");
const ResultRevision = require("../models/ResultRevision");

const SchoolClass = require("../models/SchoolClass");
const ClassSubjectAllocation = require("../models/ClassSubjectAllocation");
const SubjectResultResponsibility = require("../models/SubjectResultResponsibility");
const SubjectResultSubmission = require("../models/SubjectResultSubmission");

const Teacher = require("../models/Teacher");
const TeacherAssignment = require("../models/TeacherAssignment");
const SubjectResultCorrectionRequest = require("../models/SubjectResultCorrectionRequest");

const VALID_TERMS = ["first", "second", "third"];

const VALID_STATUSES = ["draft", "submitted", "approved", "published"];

const VALID_PRINCIPAL_DECISIONS = ["pending", "promoted", "repeat"];

const APPROVED_PREVIOUS_STATUSES = ["approved", "published"];

/*
|--------------------------------------------------------------------------
| HELPERS
|--------------------------------------------------------------------------
*/

const isValidObjectId = (value) => {
  return mongoose.Types.ObjectId.isValid(value);
};

const parsePositiveInteger = (value, fallback, max = 100) => {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed) || parsed < 1) {
    return fallback;
  }

  return Math.min(parsed, max);
};

const getAdminId = (req) => {
  return req.admin?._id || null;
};

const getStudentAuthId = (req) => {
  /*
   * Student authentication is intentionally separate from
   * admin authentication.
   *
   * Never use req.params.studentId for student authorization.
   */
  return req.student?._id || req.student?.id || null;
};

const sendError = (res, statusCode, message) => {
  return res.status(statusCode).json({
    success: false,
    message,
  });
};

const createControllerError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const escapeRegex = (value) => {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

/*
|--------------------------------------------------------------------------
| AUDIT LOGGING
|--------------------------------------------------------------------------
*/

const createResultAuditLog = async ({ req, action, description }) => {
  try {
    await createAuditLog({
      user: getAdminId(req),
      action,
      module: "RESULT",
      description,
      req,
    });
  } catch (error) {
    console.error("Result audit log error:", error.message);
  }
};

const createResultActivityLog = async ({
  req,
  action,
  studentId = null,
  details = "",
}) => {
  try {
    const adminId = getAdminId(req);

    if (!adminId) {
      return;
    }

    await logActivity({
      adminId,
      action,
      studentId,
      details,
    });
  } catch (error) {
    /*
     * Activity logging must not cause an otherwise
     * successful result operation to fail.
     */
    console.error("Result activity log error:", error.message);
  }
};

/*
|--------------------------------------------------------------------------
| RESOLVE STUDENT
|--------------------------------------------------------------------------
*/

const resolveStudent = async (studentId) => {
  if (!studentId || typeof studentId !== "string") {
    throw createControllerError("Student ID is required.", 400);
  }

  const normalizedStudentId = studentId.trim().toUpperCase();

  const student = await Student.findOne({
    studentId: normalizedStudentId,
  });

  if (!student) {
    throw createControllerError("Student not found.", 404);
  }

  return student;
};

/*
|--------------------------------------------------------------------------
| RESOLVE ACADEMIC SESSION
|--------------------------------------------------------------------------
*/

const resolveAcademicSession = async (academicSessionId) => {
  if (!academicSessionId) {
    throw createControllerError("Academic session ID is required.", 400);
  }

  if (!isValidObjectId(academicSessionId)) {
    throw createControllerError("Invalid academic session ID.", 400);
  }

  const academicSession = await AcademicSession.findById(academicSessionId);

  if (!academicSession) {
    throw createControllerError("Academic session not found.", 404);
  }

  return academicSession;
};

/*
|--------------------------------------------------------------------------
| RESOLVE TERM CONFIGURATION
|--------------------------------------------------------------------------
*/

const resolveTermConfiguration = (academicSession, term) => {
  if (!VALID_TERMS.includes(term)) {
    throw createControllerError("Term must be first, second, or third.", 400);
  }

  const configuration = academicSession.terms?.find(
    (item) => item.key === term,
  );

  if (!configuration) {
    throw createControllerError(
      `The ${term} term is not configured for this academic session.`,
      400,
    );
  }

  return configuration;
};

/*
|--------------------------------------------------------------------------
| BUILD TERM DATES
|--------------------------------------------------------------------------
*/

const buildTermDates = (termConfiguration) => {
  if (!termConfiguration) {
    return {
      closingDate: null,
      resumptionDate: null,
    };
  }

  return {
    closingDate: termConfiguration.closingDate || null,
    resumptionDate: termConfiguration.resumptionDate || null,
  };
};

/*
|--------------------------------------------------------------------------
| NORMALIZE ATTENDANCE
|--------------------------------------------------------------------------
*/

const normalizeAttendance = (attendance = {}) => {
  return {
    daysSchoolOpened: attendance?.daysSchoolOpened ?? 0,

    daysPresent: attendance?.daysPresent ?? 0,

    daysAbsent: attendance?.daysAbsent ?? 0,
  };
};

/*
|--------------------------------------------------------------------------
| NORMALIZE CONDUCT
|--------------------------------------------------------------------------
*/

const normalizeConduct = (conduct) => {
  /*
   * Current validator/model uses:
   * "good" | "bad"
   *
   * The object fallback below is retained only to
   * tolerate older stored payloads.
   */
  if (typeof conduct === "string") {
    return conduct;
  }

  if (conduct && typeof conduct === "object") {
    if (typeof conduct.value === "string") {
      return conduct.value;
    }

    if (typeof conduct.remark === "string") {
      return conduct.remark;
    }
  }

  return "good";
};

/*
|--------------------------------------------------------------------------
| CLEAR CALCULATED FIELDS
|--------------------------------------------------------------------------
*/

const clearCalculatedFields = (subjectResults = []) => {
  return subjectResults.map((subject) => ({
    subject: subject.subject,
    subjectId: subject.subjectId,
    subjectName: subject.subjectName || "",
    subjectCode: subject.subjectCode || "",
    offered: Boolean(subject.offered),

    ca1: subject.offered ? (subject.ca1 ?? null) : null,
    ca2: subject.offered ? (subject.ca2 ?? null) : null,
    exam: subject.offered ? (subject.exam ?? null) : null,

    total: null,

    firstTerm: subject.firstTerm || {
      offered: false,
      total: null,
    },

    secondTerm: subject.secondTerm || {
      offered: false,
      total: null,
    },

    cumulativeScore: null,
    weightedAverage: null,
    grade: null,
    remark: "",

    teacherComment: subject.teacherComment || "",

    // Preserve trusted teacher-submission provenance.
    sourceSubmission: subject.sourceSubmission || null,
    sourceStudentResult: subject.sourceStudentResult || null,
    sourceAllocation: subject.sourceAllocation || null,
    sourceResponsibility: subject.sourceResponsibility || null,
    sourceTeacher: subject.sourceTeacher || null,
  }));
};

/*
|--------------------------------------------------------------------------
| SUBJECT SCORE HELPERS
|--------------------------------------------------------------------------
*/

const hasCompleteSubjectScores = (subjectResults = []) => {
  const offeredSubjects = subjectResults.filter((subject) =>
    Boolean(subject.offered),
  );

  if (offeredSubjects.length === 0) {
    return false;
  }

  return offeredSubjects.every(
    (subject) =>
      Number.isFinite(subject.ca1) &&
      Number.isFinite(subject.ca2) &&
      Number.isFinite(subject.exam),
  );
};

const validateCompleteSubjectScore = (subject) => {
  if (!subject) {
    throw createControllerError("Invalid subject result.", 400);
  }

  if (!subject.offered) {
    return;
  }

  if (!Number.isFinite(subject.ca1)) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} CA1 score is required.`,
      400,
    );
  }

  if (!Number.isFinite(subject.ca2)) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} CA2 score is required.`,
      400,
    );
  }

  if (!Number.isFinite(subject.exam)) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} examination score is required.`,
      400,
    );
  }

  if (subject.ca1 < 0 || subject.ca1 > 20) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} CA1 must be between 0 and 20.`,
      400,
    );
  }

  if (subject.ca2 < 0 || subject.ca2 > 10) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} CA2 must be between 0 and 10.`,
      400,
    );
  }

  if (subject.exam < 0 || subject.exam > 70) {
    throw createControllerError(
      `${subject.subjectName || "Subject"} examination score must be between 0 and 70.`,
      400,
    );
  }
};

/*
|--------------------------------------------------------------------------
| RESOLVE SUBJECTS
|--------------------------------------------------------------------------
|
| Subject names/codes are taken from the authoritative Subject collection.
| We do not trust subject names supplied by the browser.
|
|--------------------------------------------------------------------------
*/

const resolveSubjects = async (
  subjectResults,
  trustedSubjectProvenance = [],
) => {
  if (!Array.isArray(subjectResults) || subjectResults.length === 0) {
    throw createControllerError(
      "At least one subject result is required.",
      400,
    );
  }

  const subjectIds = subjectResults.map((subject) => subject.subjectId);

  const uniqueSubjectIds = [...new Set(subjectIds.map((id) => String(id)))];

  if (uniqueSubjectIds.length !== subjectResults.length) {
    throw createControllerError(
      "A subject cannot appear more than once in a result.",
      400,
    );
  }

  for (const subjectId of uniqueSubjectIds) {
    if (!isValidObjectId(subjectId)) {
      throw createControllerError("One or more subject IDs are invalid.", 400);
    }
  }

  const provenanceMap = new Map(
    trustedSubjectProvenance.map((item) => [
      String(item.subjectId || item.subject),
      {
        sourceSubmission: item.sourceSubmission || null,
        sourceStudentResult: item.sourceStudentResult || null,
        sourceAllocation: item.sourceAllocation || null,
        sourceResponsibility: item.sourceResponsibility || null,
        sourceTeacher: item.sourceTeacher || null,
      },
    ]),
  );

  const subjects = await Subject.find({
    _id: {
      $in: uniqueSubjectIds,
    },
  }).lean();

  if (subjects.length !== uniqueSubjectIds.length) {
    throw createControllerError(
      "One or more selected subjects were not found.",
      404,
    );
  }

  const subjectMap = new Map(
    subjects.map((subject) => [subject._id.toString(), subject]),
  );

  return subjectResults.map((item) => {
    const subject = subjectMap.get(String(item.subjectId));

    if (!subject) {
      throw createControllerError(
        `Subject ${item.subjectId} was not found.`,
        404,
      );
    }

    return {
      subject: subject._id,
      subjectId: subject._id,

      subjectName: subject.name,

      subjectCode: subject.code || "",

      offered: Boolean(item.offered),

      ca1: item.offered ? (item.ca1 ?? null) : null,

      ca2: item.offered ? (item.ca2 ?? null) : null,

      exam: item.offered ? (item.exam ?? null) : null,

      teacherComment:
        typeof item.teacherComment === "string"
          ? item.teacherComment.trim()
          : "",

      // Preserve trusted teacher-submission provenance.
      ...(provenanceMap.get(String(subject._id)) || {
        sourceSubmission: null,
        sourceStudentResult: null,
        sourceAllocation: null,
        sourceResponsibility: null,
        sourceTeacher: null,
      }),
    };
  });
};

/*
|--------------------------------------------------------------------------
| GET PREVIOUS TERM RESULTS
|--------------------------------------------------------------------------
|
| Only approved/published previous-term results can contribute to
| Third Term cumulative calculations.
|
|--------------------------------------------------------------------------
*/

const getPreviousTermResults = async ({ studentId, academicSessionId }) => {
  const [firstTermResult, secondTermResult] = await Promise.all([
    Result.findOne({
      student: studentId,
      academicSession: academicSessionId,
      term: "first",
      status: {
        $in: APPROVED_PREVIOUS_STATUSES,
      },
    }).lean(),

    Result.findOne({
      student: studentId,
      academicSession: academicSessionId,
      term: "second",
      status: {
        $in: APPROVED_PREVIOUS_STATUSES,
      },
    }).lean(),
  ]);

  return {
    firstTermResults: firstTermResult?.subjectResults || [],

    secondTermResults: secondTermResult?.subjectResults || [],

    firstTermResult,
    secondTermResult,
  };
};

/*
|--------------------------------------------------------------------------
| CALCULATE RESULT DATA
|--------------------------------------------------------------------------
*/

const calculateResultData = async ({
  term,
  subjectResults,
  student,
  academicSession,
  requirePreviousTerms = false,
}) => {
  if (term === "third") {
    const previous = await getPreviousTermResults({
      studentId: student._id,
      academicSessionId: academicSession._id,
    });

    /*
     * Third Term final calculation requires
     * approved/published First and Second Term
     * results.
     */
    if (requirePreviousTerms && !previous.firstTermResult) {
      throw createControllerError(
        "Third Term requires an approved or published First Term result before it can be submitted.",
        400,
      );
    }

    if (requirePreviousTerms && !previous.secondTermResult) {
      throw createControllerError(
        "Third Term requires an approved or published Second Term result before it can be submitted.",
        400,
      );
    }

    return calculateResult({
      term,

      subjectResults,

      firstTermResults: previous.firstTermResults,

      secondTermResults: previous.secondTermResults,
    });
  }

  return calculateResult({
    term,
    subjectResults,
  });
};

/*
|--------------------------------------------------------------------------
| BUILD CALCULATED RESULT
|--------------------------------------------------------------------------
*/

const buildCalculatedResult = async ({
  term,
  subjectResults,
  student,
  academicSession,
  requirePreviousTerms = false,
}) => {
  if (!hasCompleteSubjectScores(subjectResults)) {
    throw createControllerError(
      "All offered subject scores must be completed before the result can be calculated.",
      400,
    );
  }

  subjectResults.forEach((subject) => {
    validateCompleteSubjectScore(subject);
  });

  return calculateResultData({
    term,

    subjectResults,

    student,

    academicSession,

    requirePreviousTerms,
  });
};

/*
|--------------------------------------------------------------------------
| BUILD DRAFT RESULT PAYLOAD
|--------------------------------------------------------------------------
|
| Drafts are intentionally allowed to contain incomplete
| academic scores.
|
| Calculated fields are populated only when all offered
| subject scores are complete.
|
|--------------------------------------------------------------------------
*/

const buildResultPayload = async ({
  body,
  student,
  academicSession,
  termConfiguration,
  requireCompleteCalculation = false,
  requirePreviousTerms = false,
  trustedSubjectProvenance = [],
}) => {
  const subjectResults = await resolveSubjects(
    body.subjectResults,
    trustedSubjectProvenance,
  );

  const attendance = normalizeAttendance(body.attendance);

  /*
   * Attendance is validated when supplied,
   * but it is not required for an incomplete draft.
   */
  const hasAttendance =
    body.attendance !== undefined && body.attendance !== null;

  let validatedAttendance;

  if (hasAttendance) {
    try {
      validatedAttendance = validateAttendance(attendance);
    } catch (error) {
      throw createControllerError(error.message, 400);
    }
  } else {
    validatedAttendance = normalizeAttendance();
  }

  let calculated = null;

  /*
   * If all current-term scores are complete,
   * calculate the result.
   */
  if (hasCompleteSubjectScores(subjectResults)) {
    calculated = await buildCalculatedResult({
      term: body.term,

      subjectResults,

      student,

      academicSession,

      requirePreviousTerms,
    });
  } else if (requireCompleteCalculation) {
    throw createControllerError(
      "All offered subject scores must be completed before this operation.",
      400,
    );
  }

  /*
   * If calculation has not happened yet,
   * clear all calculated fields.
   */
  const finalSubjectResults =
    calculated?.subjectResults || clearCalculatedFields(subjectResults);

  const comments = {
    classTeacher:
      typeof body.comments?.classTeacher === "string"
        ? body.comments.classTeacher.trim()
        : "",

    principal: "",

    performance: calculated?.performanceComment || "",
  };

  return {
    student: student._id,

    academicSession: academicSession._id,

    term: body.term,

    /*
     * Snapshot the student's class at the
     * time the result is created.
     */
    currentClass: student.currentClass,

    subjectResults: finalSubjectResults,

    attendance: validatedAttendance,

    affectiveDomain: body.affectiveDomain || {},

    psychomotorDomain: body.psychomotorDomain || {},

    conduct: normalizeConduct(body.conduct),

    specialReport:
      typeof body.specialReport === "string" ? body.specialReport.trim() : "",

    sports: Array.isArray(body.sports) ? body.sports : [],

    clubs: Array.isArray(body.clubs) ? body.clubs : [],

    comments,

    termDates: buildTermDates(termConfiguration),

    totalScore: calculated?.totalScore || 0,

    totalObtainableMarks: calculated?.totalObtainableMarks || 0,

    overallPercentage: calculated?.overallPercentage || 0,

    performanceComment: calculated?.performanceComment || "",

    promotionStatus: calculated?.promotionStatus || "not_applicable",

    principalDecision: "pending",

    status: "draft",
  };
};

/*
|--------------------------------------------------------------------------
| VALIDATE COMPLETE ASSESSMENT
|--------------------------------------------------------------------------
|
| Used before submitting a result.
|
|--------------------------------------------------------------------------
*/

const validateCompleteAssessment = (result) => {
  /*
   * Attendance
   */
  if (
    !result.attendance ||
    typeof result.attendance.daysSchoolOpened !== "number"
  ) {
    throw createControllerError(
      "Attendance information is required before submission.",
      400,
    );
  }

  if (result.attendance.daysSchoolOpened < 1) {
    throw createControllerError(
      "Days school opened must be greater than zero before submission.",
      400,
    );
  }

  try {
    validateAttendance({
      daysSchoolOpened: result.attendance.daysSchoolOpened,

      daysPresent: result.attendance.daysPresent,

      daysAbsent: result.attendance.daysAbsent,
    });
  } catch (error) {
    throw createControllerError(error.message, 400);
  }

  /*
   * Affective domain
   */
  const affectiveFields = [
    "punctuality",
    "attentiveness",
    "neatness",
    "politeness",
    "reliability",
    "honesty",
    "initiative",
    "attitudeToWork",
  ];

  affectiveFields.forEach((field) => {
    const value = result.affectiveDomain?.[field];

    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 5
    ) {
      throw createControllerError(
        `Affective domain field "${field}" must be scored from 0 to 5.`,
        400,
      );
    }
  });

  /*
   * Psychomotor domain
   */
  const psychomotorFields = [
    "sportingActivities",
    "handWriting",
    "fluency",
    "drawingAndPainting",
    "musicalAbility",
  ];

  psychomotorFields.forEach((field) => {
    const value = result.psychomotorDomain?.[field];

    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 5
    ) {
      throw createControllerError(
        `Psychomotor domain field "${field}" must be scored from 0 to 5.`,
        400,
      );
    }
  });

  /*
   * Class teacher comment
   */
  const classTeacherComment = result.comments?.classTeacher;

  if (typeof classTeacherComment !== "string" || !classTeacherComment.trim()) {
    throw createControllerError(
      "Class teacher comment is required before submission.",
      400,
    );
  }
};

/*
|--------------------------------------------------------------------------
| FIND RESULT
|--------------------------------------------------------------------------
*/

const findResultById = async (resultId) => {
  if (!resultId || !isValidObjectId(resultId)) {
    throw createControllerError("Invalid result ID.", 400);
  }

  const result = await Result.findById(resultId);

  if (!result) {
    throw createControllerError("Result not found.", 404);
  }

  return result;
};

/*
|--------------------------------------------------------------------------
| CREATE RESULT
|--------------------------------------------------------------------------
|
| POST /results
|
| Creates a new result as a draft.
|
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| GET OFFICIAL RESULT COMPILATION PREVIEW
|--------------------------------------------------------------------------
|
| GET /results/compilation-preview
|
| Retrieves the student's required subjects and their teacher
| submission statuses for the selected session and term.
|
| Only APPROVED teacher submissions can supply scores.
|
*/

exports.getResultCompilationPreview = asyncHandler(async (req, res) => {
  try {
    const { studentId, academicSessionId, term } = req.query;

    // 1. Resolve student.
    const student = await resolveStudent(studentId);

    // 2. Resolve academic session and term.
    const academicSession = await resolveAcademicSession(academicSessionId);

    resolveTermConfiguration(academicSession, term);

    // 3. Ensure the student's session matches the selected session.
    if (student.session !== academicSession.name) {
      return sendError(
        res,
        400,
        `This student belongs to ${student.session}, not ${academicSession.name}.`,
      );
    }

    // 4. Resolve the student's class.
    const schoolClass = await SchoolClass.findOne({
      name: student.currentClass,
    });

    if (!schoolClass) {
      return sendError(
        res,
        404,
        "The student's current class could not be found.",
      );
    }

    // 5. Resolve department scope.
    if (schoolClass.hasDepartments && !student.department) {
      return sendError(
        res,
        400,
        "This student has no department assigned. Assign a department before compiling the result.",
      );
    }

    const allocationFilter = {
      schoolClass: schoolClass._id,
      department: schoolClass.hasDepartments ? student.department : null,
      isActive: true,
    };

    // 6. Retrieve the active subject allocations for this student.
    const allocations = await ClassSubjectAllocation.find(allocationFilter)
      .populate({
        path: "schoolClass",
        select: "name hasDepartments isActive",
      })
      .populate({
        path: "department",
        select: "name isActive",
      })
      .populate({
        path: "subject",
        select: "name code isActive",
      })
      .lean();

    // Exclude allocations whose linked subject or class is inactive.
    const requiredAllocations = allocations.filter(
      (allocation) =>
        allocation.schoolClass?.isActive &&
        allocation.subject?.isActive &&
        (!allocation.department || allocation.department.isActive),
    );

    if (requiredAllocations.length === 0) {
      return sendError(
        res,
        404,
        "No active subject allocations were found for this student's class and department.",
      );
    }

    const allocationIds = requiredAllocations.map(
      (allocation) => allocation._id,
    );

    // 7. Retrieve designated responsibilities and submissions.
    const [responsibilities, submissions] = await Promise.all([
      SubjectResultResponsibility.find({
        allocation: { $in: allocationIds },
        academicSession: academicSession._id,
        term,
      }).lean(),

      SubjectResultSubmission.find({
        allocation: { $in: allocationIds },
        academicSession: academicSession._id,
        term,
      })
        .select("allocation status studentResults approvedAt")
        .lean(),
    ]);

    const responsibilityMap = new Map(
      responsibilities.map((item) => [item.allocation.toString(), item]),
    );

    const submissionMap = new Map(
      submissions.map((item) => [item.allocation.toString(), item]),
    );

    // 8. Build the student's compilation preview.
    const compiledSubjects = requiredAllocations.map((allocation) => {
      const allocationId = allocation._id.toString();

      const responsibility = responsibilityMap.get(allocationId);

      const submission = submissionMap.get(allocationId);

      const studentResult = submission?.studentResults?.find(
        (item) => item.student?.toString() === student._id.toString(),
      );

      let status = "not_started";

      if (!responsibility) {
        status = "not_assigned";
      } else if (submission) {
        status = submission.status;

        if (submission.status === "approved") {
          if (!studentResult) {
            status = "student_missing";
          } else if (
            studentResult.offered !== false &&
            ![studentResult.ca1, studentResult.ca2, studentResult.exam].every(
              (value) => typeof value === "number" && Number.isFinite(value),
            )
          ) {
            status = "approved_incomplete";
          }
        }
      }

      const approved = status === "approved";

      return {
        allocationId,

        subjectId: allocation.subject._id,

        subjectName: allocation.subject.name,

        subjectCode: allocation.subject.code || "",

        department: allocation.department?.name || null,

        responsibilityId: responsibility?._id || null,

        submissionId: approved ? submission._id : null,

        status,

        approvedAt: approved ? submission.approvedAt : null,

        // Never transfer scores from unapproved submissions.
        offered: approved ? studentResult.offered !== false : true,

        ca1:
          approved && studentResult.offered !== false
            ? studentResult.ca1
            : null,

        ca2:
          approved && studentResult.offered !== false
            ? studentResult.ca2
            : null,

        exam:
          approved && studentResult.offered !== false
            ? studentResult.exam
            : null,

        teacherComment: approved ? studentResult.teacherComment || "" : "",
      };
    });

    const approvedSubjects = compiledSubjects.filter(
      (item) => item.status === "approved",
    ).length;

    const existingResult = await Result.findOne({
      student: student._id,
      academicSession: academicSession._id,
      term,
    })
      .select("_id status")
      .lean();

    return res.status(200).json({
      success: true,

      student: {
        _id: student._id,
        studentId: student.studentId,
        firstName: student.firstName,
        lastName: student.lastName,
        currentClass: student.currentClass,
        department: student.department || null,
      },

      academicSession: {
        _id: academicSession._id,
        name: academicSession.name,
      },

      term,

      existingResult,

      compilation: {
        totalSubjects: compiledSubjects.length,

        approvedSubjects,

        pendingSubjects: compiledSubjects.length - approvedSubjects,

        isComplete:
          compiledSubjects.length > 0 &&
          approvedSubjects === compiledSubjects.length,

        subjects: compiledSubjects,
      },
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to retrieve result compilation preview.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| COMPILE OFFICIAL STUDENT RESULT
|--------------------------------------------------------------------------
|
| POST /results/compile
|
| Creates an official result draft using approved subject
| teacher submissions only.
|
| Scores and provenance are retrieved from the database.
| Browser-supplied subject scores are never trusted.
|
|--------------------------------------------------------------------------
*/

exports.compileStudentResult = asyncHandler(async (req, res) => {
  try {
    const { studentId, academicSessionId, term } = req.body;

    // 1. Resolve student, academic session and term.
    const student = await resolveStudent(studentId);

    const academicSession = await resolveAcademicSession(academicSessionId);

    const termConfiguration = resolveTermConfiguration(academicSession, term);

    // 2. Ensure the student belongs to the selected session.
    if (student.session !== academicSession.name) {
      return sendError(
        res,
        400,
        `This student belongs to ${student.session}, not ${academicSession.name}.`,
      );
    }

    // 3. Prevent duplicate official results.
    const existingResult = await Result.findOne({
      student: student._id,
      academicSession: academicSession._id,
      term,
    });

    if (existingResult) {
      return sendError(
        res,
        409,
        `A ${term} term result already exists for this student in the selected academic session.`,
      );
    }

    // 4. Resolve the student's class.
    const schoolClass = await SchoolClass.findOne({
      name: student.currentClass,
    });

    if (!schoolClass) {
      return sendError(
        res,
        404,
        "The student's current class could not be found.",
      );
    }

    // 5. Validate department assignment.
    if (schoolClass.hasDepartments && !student.department) {
      return sendError(
        res,
        400,
        "This student has no department assigned. Assign a department before compiling the result.",
      );
    }

    // 6. Retrieve active subject allocations.
    const allocations = await ClassSubjectAllocation.find({
      schoolClass: schoolClass._id,
      department: schoolClass.hasDepartments ? student.department : null,
      isActive: true,
    })
      .populate({
        path: "schoolClass",
        select: "name hasDepartments isActive",
      })
      .populate({
        path: "department",
        select: "name isActive",
      })
      .populate({
        path: "subject",
        select: "name code isActive",
      })
      .lean();

    const requiredAllocations = allocations.filter(
      (allocation) =>
        allocation.schoolClass?.isActive &&
        allocation.subject?.isActive &&
        (!allocation.department || allocation.department.isActive),
    );

    if (requiredAllocations.length === 0) {
      return sendError(
        res,
        404,
        "No active subject allocations were found for this student's class and department.",
      );
    }

    const allocationIds = requiredAllocations.map(
      (allocation) => allocation._id,
    );

    // 7. Retrieve responsibilities and teacher submissions.
    const [responsibilities, submissions] = await Promise.all([
      SubjectResultResponsibility.find({
        allocation: { $in: allocationIds },
        academicSession: academicSession._id,
        term,
      }).lean(),

      SubjectResultSubmission.find({
        allocation: { $in: allocationIds },
        academicSession: academicSession._id,
        term,
      })
        .select(
          "allocation responsibility status studentResults approvedAt submittedByTeacher",
        )
        .lean(),
    ]);

    const responsibilityMap = new Map(
      responsibilities.map((item) => [item.allocation.toString(), item]),
    );

    const submissionMap = new Map(
      submissions.map((item) => [item.allocation.toString(), item]),
    );

    // 8. Validate every required subject and collect its approved scores.
    const subjectResults = [];
    const trustedSubjectProvenance = [];
    const incompleteSubjects = [];

    for (const allocation of requiredAllocations) {
      const allocationId = allocation._id.toString();
      const subjectName = allocation.subject.name;

      const responsibility = responsibilityMap.get(allocationId);

      const submission = submissionMap.get(allocationId);

      if (!responsibility) {
        incompleteSubjects.push(`${subjectName} (teacher not assigned)`);
        continue;
      }

      if (!submission) {
        incompleteSubjects.push(`${subjectName} (no submission)`);
        continue;
      }

      if (submission.status !== "approved") {
        incompleteSubjects.push(`${subjectName} (${submission.status})`);
        continue;
      }

      // Ensure the submission belongs to the current responsibility.
      if (
        !submission.responsibility ||
        submission.responsibility.toString() !== responsibility._id.toString()
      ) {
        incompleteSubjects.push(`${subjectName} (responsibility mismatch)`);
        continue;
      }

      const studentResult = submission.studentResults?.find(
        (item) => item.student?.toString() === student._id.toString(),
      );

      if (!studentResult) {
        incompleteSubjects.push(`${subjectName} (student score missing)`);
        continue;
      }

      const subjectData = {
        subjectId: allocation.subject._id,
        offered: studentResult.offered !== false,
        ca1: studentResult.offered !== false ? studentResult.ca1 : null,
        ca2: studentResult.offered !== false ? studentResult.ca2 : null,
        exam: studentResult.offered !== false ? studentResult.exam : null,
        teacherComment: studentResult.teacherComment || "",
      };

      // Validate the approved score values and ranges.
      validateCompleteSubjectScore({
        ...subjectData,
        subjectName,
      });

      subjectResults.push(subjectData);

      // Provenance is constructed from trusted database records.
      trustedSubjectProvenance.push({
        subjectId: allocation.subject._id,
        sourceSubmission: submission._id,
        sourceStudentResult: studentResult._id,
        sourceAllocation: allocation._id,
        sourceResponsibility: responsibility._id,
        sourceTeacher: submission.submittedByTeacher || null,
      });
    }

    if (incompleteSubjects.length > 0) {
      return sendError(
        res,
        400,
        `Cannot compile this result. The following subjects are not ready: ${incompleteSubjects.join(", ")}.`,
      );
    }

    // 9. Require at least one offered subject.
    if (!subjectResults.some((subject) => subject.offered)) {
      return sendError(
        res,
        400,
        "At least one subject must be offered before a result can be compiled.",
      );
    }

    // 10. Build the official result draft.
    // Only database-retrieved subject scores are passed here.
    const payload = await buildResultPayload({
      body: {
        studentId,
        academicSessionId,
        term,
        subjectResults,
      },

      student,

      academicSession,

      termConfiguration,

      requireCompleteCalculation: true,

      // Previous-term requirements are enforced when the
      // result is submitted for official review.
      requirePreviousTerms: false,

      trustedSubjectProvenance,
    });

    payload.createdBy = getAdminId(req);
    payload.updatedBy = getAdminId(req);

    // 11. Save the official result as a draft.
    const result = await Result.create(payload);

    // 12. Audit log.
    await createResultAuditLog({
      req,
      action: "CREATE",
      description: `${req.admin.fullName} compiled a ${term} term result draft for student ${student.studentId} from approved subject submissions.`,
    });

    // 13. Activity log.
    await createResultActivityLog({
      req,
      action: "CREATE_RESULT",
      studentId: student.studentId,
      details: `Compiled ${term} term result draft from approved subject submissions.`,
    });

    return res.status(201).json({
      success: true,
      message: "Student result compiled successfully as a draft.",
      result,
    });
  } catch (error) {
    if (error.code === 11000) {
      return sendError(
        res,
        409,
        "A result already exists for this student, academic session, and term.",
      );
    }

    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to compile student result.",
    );
  }
});

exports.createResult = asyncHandler(async (req, res) => {
  try {
    const { studentId, academicSessionId, term } = req.body;

    /*
     * Resolve the student from the authoritative
     * Student collection.
     */
    const student = await resolveStudent(studentId);

    /*
     * Resolve the academic session.
     */
    const academicSession = await resolveAcademicSession(academicSessionId);

    /*
     * Resolve and validate the term
     * configuration.
     */
    const termConfiguration = resolveTermConfiguration(academicSession, term);

    /*
     * Prevent duplicate results for the
     * same student/session/term.
     */
    const existingResult = await Result.findOne({
      student: student._id,
      academicSession: academicSession._id,
      term,
    });

    if (existingResult) {
      return sendError(
        res,
        409,
        `A ${term} term result already exists for this student in the selected academic session.`,
      );
    }

    /*
     * Build the draft payload.
     *
     * We deliberately do NOT require complete
     * assessment data at draft creation.
     */
    const payload = await buildResultPayload({
      body: req.body,

      student,

      academicSession,

      termConfiguration,

      requireCompleteCalculation: false,

      requirePreviousTerms: false,
    });

    payload.createdBy = getAdminId(req);

    payload.updatedBy = getAdminId(req);

    const result = await Result.create(payload);

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "CREATE",

      description: `${req.admin.fullName} created a ${term} term result draft for student ${student.studentId}.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "CREATE_RESULT",

      studentId: student.studentId,

      details: `Created ${term} term result draft.`,
    });

    return res.status(201).json({
      success: true,

      message: "Result draft created successfully.",

      result,
    });
  } catch (error) {
    /*
     * MongoDB duplicate-key protection.
     */
    if (error.code === 11000) {
      return sendError(
        res,
        409,
        "A result already exists for this student, academic session, and term.",
      );
    }

    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to create result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET RESULTS
|--------------------------------------------------------------------------
|
| GET /results
|
| Admin result listing with filtering,
| searching and pagination.
|
|--------------------------------------------------------------------------
*/

exports.getResults = asyncHandler(async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      term,
      currentClass,
      academicSessionId,
      studentId,
      search,
    } = req.query;

    const pageNumber = parsePositiveInteger(page, 1, 100000);

    const limitNumber = parsePositiveInteger(limit, 20, 100);

    const filter = {};

    /*
     * Status filter.
     */
    if (status) {
      if (!VALID_STATUSES.includes(status)) {
        return sendError(res, 400, "Invalid result status.");
      }

      filter.status = status;
    }

    /*
     * Term filter.
     */
    if (term) {
      if (!VALID_TERMS.includes(term)) {
        return sendError(res, 400, "Invalid term.");
      }

      filter.term = term;
    }

    /*
     * Current class filter.
     */
    if (currentClass) {
      filter.currentClass = currentClass.trim();
    }

    /*
     * Academic session filter.
     */
    if (academicSessionId) {
      if (!isValidObjectId(academicSessionId)) {
        return sendError(res, 400, "Invalid academic session ID.");
      }

      filter.academicSession = new mongoose.Types.ObjectId(academicSessionId);
    }

    /*
     * Student ID filter.
     */
    if (studentId) {
      filter.student = await resolveStudent(studentId).then(
        (student) => student._id,
      );
    }

    /*
     * Search.
     *
     * Search is applied to the student ID,
     * first name, last name and other name.
     *
     * Regex characters are escaped to prevent
     * unintended regular expressions.
     */
    let studentIds = null;

    if (typeof search === "string" && search.trim()) {
      const searchValue = escapeRegex(search.trim());

      const matchingStudents = await Student.find({
        $or: [
          {
            studentId: {
              $regex: searchValue,
              $options: "i",
            },
          },

          {
            firstName: {
              $regex: searchValue,
              $options: "i",
            },
          },

          {
            lastName: {
              $regex: searchValue,
              $options: "i",
            },
          },

          {
            otherName: {
              $regex: searchValue,
              $options: "i",
            },
          },
        ],
      })
        .select("_id")
        .lean();

      studentIds = matchingStudents.map((student) => student._id);

      /*
       * No matching students means no matching
       * results.
       */
      if (studentIds.length === 0) {
        return res.status(200).json({
          success: true,

          results: [],

          pagination: {
            page: pageNumber,

            limit: limitNumber,

            total: 0,

            totalPages: 0,
          },
        });
      }

      filter.student = {
        $in: studentIds,
      };
    }

    const skip = (pageNumber - 1) * limitNumber;

    const [results, total] = await Promise.all([
      Result.find(filter)
        .populate({
          path: "student",
          select: "studentId firstName lastName otherName currentClass",
        })

        .populate({
          path: "academicSession",
          select: "name isActive terms",
        })

        .sort({
          createdAt: -1,
        })

        .skip(skip)

        .limit(limitNumber)

        .lean(),

      Result.countDocuments(filter),
    ]);

    const totalPages = total === 0 ? 0 : Math.ceil(total / limitNumber);

    return res.status(200).json({
      success: true,

      results,

      pagination: {
        page: pageNumber,

        limit: limitNumber,

        total,

        totalPages,
      },
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch results.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET RESULT CORRECTIONS
|--------------------------------------------------------------------------
|
| GET /result-corrections
|
|--------------------------------------------------------------------------
*/

exports.getResultCorrections = asyncHandler(async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      status,
      term,
      currentClass,
      academicSessionId,
      studentId,
      search,
    } = req.query;

    const pageNumber = parsePositiveInteger(page, 1, 100000);
    const limitNumber = parsePositiveInteger(limit, 20, 100);

    const filter = {};

    const validCorrectionStatuses = [
      "draft",
      "submitted",
      "approved",
      "rejected",
      "published",
      "cancelled",
    ];

    if (status) {
      if (!validCorrectionStatuses.includes(status)) {
        return sendError(res, 400, "Invalid correction status.");
      }

      filter.status = status;
    }

    if (term) {
      if (!VALID_TERMS.includes(term)) {
        return sendError(res, 400, "Invalid term.");
      }

      filter.term = term;
    }

    if (academicSessionId) {
      if (!isValidObjectId(academicSessionId)) {
        return sendError(res, 400, "Invalid academic session ID.");
      }

      filter.academicSession = new mongoose.Types.ObjectId(academicSessionId);
    }

    /*
     * Resolve all student-related filters together.
     * This ensures studentId, class and search filters
     * are combined rather than overwriting one another.
     */
    let matchingStudentIds = null;

    const intersectStudentIds = (ids) => {
      const nextIds = new Set(ids.map(String));

      matchingStudentIds =
        matchingStudentIds === null
          ? nextIds
          : new Set([...matchingStudentIds].filter((id) => nextIds.has(id)));
    };

    if (studentId) {
      const student = await resolveStudent(studentId);
      intersectStudentIds([student._id]);
    }

    if (currentClass) {
      const students = await Student.find({
        currentClass: currentClass.trim(),
      })
        .select("_id")
        .lean();

      intersectStudentIds(students.map((student) => student._id));
    }

    if (typeof search === "string" && search.trim()) {
      const searchValue = escapeRegex(search.trim());

      const students = await Student.find({
        $or: [
          {
            studentId: {
              $regex: searchValue,
              $options: "i",
            },
          },
          {
            firstName: {
              $regex: searchValue,
              $options: "i",
            },
          },
          {
            lastName: {
              $regex: searchValue,
              $options: "i",
            },
          },
          {
            otherName: {
              $regex: searchValue,
              $options: "i",
            },
          },
        ],
      })
        .select("_id")
        .lean();

      intersectStudentIds(students.map((student) => student._id));
    }

    if (matchingStudentIds !== null) {
      filter.student = {
        $in: [...matchingStudentIds].map(
          (id) => new mongoose.Types.ObjectId(id),
        ),
      };

      if (matchingStudentIds.size === 0) {
        return res.status(200).json({
          success: true,
          corrections: [],
          pagination: {
            page: pageNumber,
            limit: limitNumber,
            total: 0,
            totalPages: 0,
          },
        });
      }
    }

    const skip = (pageNumber - 1) * limitNumber;

    const [corrections, total] = await Promise.all([
      ResultRevision.find(filter)
        .populate({
          path: "student",
          select: "studentId firstName lastName otherName currentClass",
        })
        .populate({
          path: "academicSession",
          select: "name isActive terms",
        })
        .populate({
          path: "result",
          select: "status totalScore average remark principalDecision",
        })
        .populate({
          path: "createdBy",
          select: "fullName email role",
        })
        .populate({
          path: "updatedBy",
          select: "fullName email role",
        })
        .populate({
          path: "submittedBy",
          select: "fullName email role",
        })
        .populate({
          path: "approvedBy",
          select: "fullName email role",
        })
        .populate({
          path: "rejectedBy",
          select: "fullName email role",
        })
        .populate({
          path: "publishedBy",
          select: "fullName email role",
        })
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limitNumber)
        .lean(),

      ResultRevision.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      corrections,
      pagination: {
        page: pageNumber,
        limit: limitNumber,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limitNumber),
      },
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch result corrections.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET SINGLE RESULT
|--------------------------------------------------------------------------
|
| GET /results/:id
|
|--------------------------------------------------------------------------
*/

exports.getResult = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    await result.populate([
      {
        path: "student",
        select:
          "studentId firstName lastName otherName gender dateOfBirth currentClass session photo",
      },

      {
        path: "academicSession",
        select: "name isActive terms",
      },

      {
        path: "subjectResults.subject",
        select: "name code isActive",
      },

      {
        path: "createdBy",
        select: "fullName email role",
      },

      {
        path: "updatedBy",
        select: "fullName email role",
      },

      {
        path: "submittedBy",
        select: "fullName email role",
      },

      {
        path: "approvedBy",
        select: "fullName email role",
      },

      {
        path: "publishedBy",
        select: "fullName email role",
      },
    ]);

    return res.status(200).json({
      success: true,
      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| UPDATE RESULT
|--------------------------------------------------------------------------
|
| PUT /results/:id
|
| Only draft results can be edited through
| this endpoint.
|
|--------------------------------------------------------------------------
*/

exports.updateResult = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    /*
     * Once submitted, approved or published,
     * the normal result-edit endpoint must
     * no longer modify the assessment.
     */
    if (result.status !== "draft") {
      return sendError(
        res,
        409,
        `A result with status "${result.status}" cannot be edited. Only draft results can be updated.`,
      );
    }

    /*
     * The identity of an existing result is
     * immutable.
     *
     * Do not allow the browser to move a result
     * to another student/session/term.
     */
    if (
      req.body.studentId &&
      req.body.studentId.trim().toUpperCase() !==
        (await Student.findById(result.student))?.studentId?.toUpperCase()
    ) {
      return sendError(
        res,
        400,
        "The student associated with an existing result cannot be changed.",
      );
    }

    if (
      req.body.academicSessionId &&
      String(req.body.academicSessionId) !== String(result.academicSession)
    ) {
      return sendError(
        res,
        400,
        "The academic session of an existing result cannot be changed.",
      );
    }

    if (req.body.term && req.body.term !== result.term) {
      return sendError(
        res,
        400,
        "The term of an existing result cannot be changed.",
      );
    }

    /*
     * Resolve the original student and
     * academic session from the stored result.
     */
    const student = await Student.findById(result.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this result no longer exists.",
      );
    }

    const academicSession = await AcademicSession.findById(
      result.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this result no longer exists.",
      );
    }

    const termConfiguration = resolveTermConfiguration(
      academicSession,
      result.term,
    );

    /*
     * Merge existing result data with the
     * submitted changes.
     *
     * This allows partial draft editing.
     */
    const mergedBody = {
      studentId: student.studentId,

      academicSessionId: academicSession._id.toString(),

      term: result.term,

      subjectResults:
        req.body.subjectResults ??
        result.subjectResults.map((subject) => ({
          subjectId:
            subject.subject?.toString() || subject.subjectId?.toString(),

          offered: Boolean(subject.offered),

          ca1: subject.ca1 ?? null,

          ca2: subject.ca2 ?? null,

          exam: subject.exam ?? null,

          teacherComment: subject.teacherComment || "",
        })),

      attendance: req.body.attendance ?? result.attendance,

      affectiveDomain: req.body.affectiveDomain ?? result.affectiveDomain,

      psychomotorDomain: req.body.psychomotorDomain ?? result.psychomotorDomain,

      conduct: req.body.conduct ?? result.conduct,

      specialReport: req.body.specialReport ?? result.specialReport,

      sports: req.body.sports ?? result.sports,

      clubs: req.body.clubs ?? result.clubs,

      comments: req.body.comments ?? {
        classTeacher: result.comments?.classTeacher || "",
      },
    };

    /*
     * Build the updated draft.
     *
     * We intentionally do not require previous
     * terms here because this is still a draft.
     */
    const payload = await buildResultPayload({
      body: mergedBody,

      student,

      academicSession,

      termConfiguration,

      requireCompleteCalculation: false,

      requirePreviousTerms: false,

      // Preserve provenance for subjects already in this result.
      // Newly added manual subjects will have null provenance.
      trustedSubjectProvenance: result.subjectResults.map((subject) => ({
        subjectId: subject.subject?.toString(),

        sourceSubmission: subject.sourceSubmission || null,
        sourceStudentResult: subject.sourceStudentResult || null,
        sourceAllocation: subject.sourceAllocation || null,
        sourceResponsibility: subject.sourceResponsibility || null,
        sourceTeacher: subject.sourceTeacher || null,
      })),
    });

    /*
     * Preserve the original identity and
     * snapshot fields.
     */
    result.student = result.student;

    result.academicSession = result.academicSession;

    result.term = result.term;

    /*
     * Important:
     * currentClass is a snapshot.
     *
     * We preserve the class that was stored when
     * the result was originally created instead
     * of silently changing it because the student
     * may have moved classes later.
     */
    result.currentClass = result.currentClass;

    result.subjectResults = payload.subjectResults;

    result.attendance = payload.attendance;

    result.affectiveDomain = payload.affectiveDomain;

    result.psychomotorDomain = payload.psychomotorDomain;

    result.conduct = payload.conduct;

    result.specialReport = payload.specialReport;

    result.sports = payload.sports;

    result.clubs = payload.clubs;

    result.comments = {
      classTeacher: payload.comments?.classTeacher || "",

      principal: result.comments?.principal || "",

      performance: payload.performanceComment || "",
    };

    result.termDates = result.termDates || payload.termDates;

    result.totalScore = payload.totalScore;

    result.totalObtainableMarks = payload.totalObtainableMarks;

    result.overallPercentage = payload.overallPercentage;

    result.performanceComment = payload.performanceComment;

    result.promotionStatus = payload.promotionStatus;

    /*
     * Updating a draft means it has not yet
     * been approved by the principal.
     */
    result.principalDecision = "pending";

    result.status = "draft";

    result.updatedBy = getAdminId(req);

    result.submittedBy = null;

    result.submittedAt = null;

    result.approvedBy = null;

    result.approvedAt = null;

    result.publishedBy = null;

    result.publishedAt = null;

    await result.save();

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "UPDATE",

      description: `${req.admin.fullName} updated the ${result.term} term result draft for student ${student.studentId}.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "UPDATE_RESULT",

      studentId: student.studentId,

      details: `Updated ${result.term} term result draft.`,
    });

    return res.status(200).json({
      success: true,

      message: "Result draft updated successfully.",

      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to update result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| SUBMIT RESULT
|--------------------------------------------------------------------------
|
| POST /results/:id/submit
|
| A result can only be submitted when all required
| academic and assessment information is complete.
|
| The server recalculates the result before submission.
| Calculated values from the browser/database are never
| trusted as the source of truth.
|
|--------------------------------------------------------------------------
*/

exports.submitResult = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    /*
     * Only draft results can be submitted.
     */
    if (result.status !== "draft") {
      return sendError(
        res,
        409,
        `A result with status "${result.status}" cannot be submitted. Only draft results can be submitted.`,
      );
    }

    /*
     * Load the authoritative student.
     */
    const student = await Student.findById(result.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this result no longer exists.",
      );
    }

    /*
     * Load the authoritative academic session.
     */
    const academicSession = await AcademicSession.findById(
      result.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this result no longer exists.",
      );
    }

    const termConfiguration = resolveTermConfiguration(
      academicSession,
      result.term,
    );

    /*
     * Resolve the subjects again.
     *
     * This ensures that subject names/codes come
     * from the database and not from client data.
     */
    const subjectResults = await resolveSubjects(
      result.subjectResults.map((subject) => ({
        subjectId: subject.subject?.toString() || subject.subjectId?.toString(),

        offered: Boolean(subject.offered),

        ca1: subject.ca1 ?? null,

        ca2: subject.ca2 ?? null,

        exam: subject.exam ?? null,

        teacherComment: subject.teacherComment || "",
      })),
    );

    /*
     * Every offered subject must have a complete
     * score before submission.
     */
    if (!hasCompleteSubjectScores(subjectResults)) {
      return sendError(
        res,
        400,
        "All offered subject scores must be completed before the result can be submitted.",
      );
    }

    subjectResults.forEach((subject) => {
      validateCompleteSubjectScore(subject);
    });

    /*
     * Validate all required non-academic
     * assessment information.
     */
    try {
      validateCompleteAssessment(result);
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Recalculate the complete result.
     *
     * Third Term additionally requires approved
     * or published First and Second Term results.
     */
    let calculated;

    try {
      calculated = await buildCalculatedResult({
        term: result.term,

        subjectResults,

        student,

        academicSession,

        requirePreviousTerms: result.term === "third",
      });
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Update all server-calculated values.
     */
    result.subjectResults = calculated.subjectResults;

    result.totalScore = calculated.totalScore;

    result.totalObtainableMarks = calculated.totalObtainableMarks;

    result.overallPercentage = calculated.overallPercentage;

    result.performanceComment = calculated.performanceComment;

    result.promotionStatus = calculated.promotionStatus;

    /*
     * Preserve the principal's decision as
     * pending until the Principal approves.
     */
    result.principalDecision = "pending";

    /*
     * Preserve the result's existing class snapshot.
     */
    result.currentClass = result.currentClass;

    result.termDates = buildTermDates(termConfiguration);

    /*
     * Update lifecycle information.
     */
    result.status = "submitted";

    result.submittedBy = getAdminId(req);

    result.submittedAt = new Date();

    result.updatedBy = getAdminId(req);

    /*
     * A newly submitted result must not retain
     * an old approval/publication timestamp.
     */
    result.approvedBy = null;

    result.approvedAt = null;

    result.publishedBy = null;

    result.publishedAt = null;

    await result.save();

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "SUBMIT",

      description: `${req.admin.fullName} submitted the ${result.term} term result for student ${student.studentId} for Principal review.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "SUBMIT_RESULT",

      studentId: student.studentId,

      details: `Submitted ${result.term} term result for Principal review.`,
    });

    return res.status(200).json({
      success: true,

      message: "Result submitted successfully for Principal review.",

      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to submit result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| APPROVE RESULT
|--------------------------------------------------------------------------
|
| PATCH /results/:id/approve
|
| Principal reviews the submitted result.
|
| Third Term:
| - System calculates promotion recommendation.
| - Principal must explicitly choose promoted/repeat.
|
|--------------------------------------------------------------------------
*/

exports.approveResult = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    /*
     * Only submitted results can be approved.
     */
    if (result.status !== "submitted") {
      return sendError(
        res,
        409,
        `A result with status "${result.status}" cannot be approved. Only submitted results can be approved.`,
      );
    }

    /*
     * Principal comment is required.
     */
    const principalComment =
      typeof req.body?.principalComment === "string"
        ? req.body.principalComment.trim()
        : "";

    if (!principalComment) {
      return sendError(
        res,
        400,
        "Principal comment is required before approval.",
      );
    }

    /*
     * Load authoritative student.
     */
    const student = await Student.findById(result.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this result no longer exists.",
      );
    }

    /*
     * Load authoritative academic session.
     */
    const academicSession = await AcademicSession.findById(
      result.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this result no longer exists.",
      );
    }

    const termConfiguration = resolveTermConfiguration(
      academicSession,
      result.term,
    );

    /*
     * Resolve subjects from the authoritative
     * Subject collection.
     */
    const subjectResults = await resolveSubjects(
      result.subjectResults.map((subject) => ({
        subjectId: subject.subject?.toString() || subject.subjectId?.toString(),

        offered: Boolean(subject.offered),

        ca1: subject.ca1 ?? null,

        ca2: subject.ca2 ?? null,

        exam: subject.exam ?? null,

        teacherComment: subject.teacherComment || "",
      })),
    );

    /*
     * Revalidate complete subject scores.
     */
    if (!hasCompleteSubjectScores(subjectResults)) {
      return sendError(
        res,
        400,
        "All offered subject scores must be completed before approval.",
      );
    }

    subjectResults.forEach((subject) => {
      validateCompleteSubjectScore(subject);
    });

    /*
     * Revalidate attendance, affective domain,
     * psychomotor domain and class teacher comment.
     */
    try {
      validateCompleteAssessment(result);
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Recalculate AGAIN before approval.
     *
     * This is important because calculated values
     * must always be derived from authoritative
     * source data.
     */
    let calculated;

    try {
      calculated = await buildCalculatedResult({
        term: result.term,

        subjectResults,

        student,

        academicSession,

        requirePreviousTerms: result.term === "third",
      });
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Third Term requires an explicit Principal
     * decision.
     */
    let principalDecision = "pending";

    if (result.term === "third") {
      const requestedDecision = req.body?.principalDecision;

      if (!["promoted", "repeat"].includes(requestedDecision)) {
        return sendError(
          res,
          400,
          "For Third Term, the Principal must explicitly choose either promoted or repeat.",
        );
      }

      /*
       * The system recommendation is retained
       * separately in promotionStatus.
       *
       * The Principal remains the final authority.
       */
      principalDecision = requestedDecision;
    }

    /*
     * Update authoritative calculated fields.
     */
    result.subjectResults = calculated.subjectResults;

    result.totalScore = calculated.totalScore;

    result.totalObtainableMarks = calculated.totalObtainableMarks;

    result.overallPercentage = calculated.overallPercentage;

    result.performanceComment = calculated.performanceComment;

    result.promotionStatus = calculated.promotionStatus;

    /*
     * Store the Principal's comment.
     */
    result.comments = {
      classTeacher: result.comments?.classTeacher || "",

      principal: principalComment,

      performance: calculated.performanceComment || "",
    };

    /*
     * For First and Second Term there is no
     * promotion decision.
     */
    if (result.term !== "third") {
      principalDecision = "pending";
    }

    result.principalDecision = principalDecision;

    /*
     * Update lifecycle fields.
     */
    result.status = "approved";

    result.approvedBy = getAdminId(req);

    result.approvedAt = new Date();

    result.updatedBy = getAdminId(req);

    /*
     * A result that has just been approved
     * has not yet been published.
     */
    result.publishedBy = null;

    result.publishedAt = null;

    result.termDates = buildTermDates(termConfiguration);

    await result.save();

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "APPROVE",

      description: `${req.admin.fullName} approved the ${result.term} term result for student ${student.studentId}.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "APPROVE_RESULT",

      studentId: student.studentId,

      details: `Approved ${result.term} term result. Principal decision: ${principalDecision}.`,
    });

    return res.status(200).json({
      success: true,

      message: "Result approved successfully.",

      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to approve result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| UPDATE PRINCIPAL COMMENT
|--------------------------------------------------------------------------
|
| PATCH /results/:id/principal-comment
|
| Allows the Principal to update the comment while
| the result is still under review/approval.
|
| A draft cannot receive a Principal comment because
| it has not reached the Principal review stage.
|
|--------------------------------------------------------------------------
*/

exports.updatePrincipalComment = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    /*
     * Principal comments are only meaningful
     * after class teacher submission.
     */
    if (!["submitted", "approved"].includes(result.status)) {
      return sendError(
        res,
        409,
        `A Principal comment cannot be updated while the result has status "${result.status}".`,
      );
    }

    const principalComment =
      typeof req.body?.principal === "string" ? req.body.principal.trim() : "";

    if (!principalComment) {
      return sendError(res, 400, "Principal comment is required.");
    }

    result.comments = {
      classTeacher: result.comments?.classTeacher || "",

      principal: principalComment,

      performance: result.performanceComment || "",
    };

    result.updatedBy = getAdminId(req);

    await result.save();

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "UPDATE_PRINCIPAL_COMMENT",

      description: `${req.admin.fullName} updated the Principal comment for result ${result._id}.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "UPDATE_PRINCIPAL_COMMENT",

      studentId: result.student?.toString() || null,

      details: "Updated Principal comment on result.",
    });

    return res.status(200).json({
      success: true,

      message: "Principal comment updated successfully.",

      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to update Principal comment.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| PUBLISH RESULT
|--------------------------------------------------------------------------
|
| PATCH /results/:id/publish
|
| Only approved results can be published.
|
| Once published, the result becomes visible to
| the authenticated student.
|
|--------------------------------------------------------------------------
*/

exports.publishResult = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    /*
     * Only approved results can be published.
     */
    if (result.status !== "approved") {
      return sendError(
        res,
        409,
        `A result with status "${result.status}" cannot be published. Only approved results can be published.`,
      );
    }

    /*
     * Publishing must be an explicit action.
     */
    if (req.body?.confirm !== true) {
      return sendError(res, 400, "Publishing must be explicitly confirmed.");
    }

    /*
     * A Principal comment must exist before
     * publication.
     */
    const principalComment = result.comments?.principal;

    if (typeof principalComment !== "string" || !principalComment.trim()) {
      return sendError(
        res,
        400,
        "A Principal comment is required before the result can be published.",
      );
    }

    /*
     * Third Term must have an explicit Principal
     * decision before publication.
     */
    if (result.term === "third") {
      if (!["promoted", "repeat"].includes(result.principalDecision)) {
        return sendError(
          res,
          400,
          "A final Principal decision of promoted or repeat is required before Third Term publication.",
        );
      }
    }

    /*
     * Load the authoritative student.
     */
    const student = await Student.findById(result.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this result no longer exists.",
      );
    }

    /*
     * Load the academic session.
     */
    const academicSession = await AcademicSession.findById(
      result.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this result no longer exists.",
      );
    }

    const termConfiguration = resolveTermConfiguration(
      academicSession,
      result.term,
    );

    /*
     * Re-resolve all subjects from the
     * authoritative Subject collection.
     */
    const subjectResults = await resolveSubjects(
      result.subjectResults.map((subject) => ({
        subjectId: subject.subject?.toString() || subject.subjectId?.toString(),

        offered: Boolean(subject.offered),

        ca1: subject.ca1 ?? null,

        ca2: subject.ca2 ?? null,

        exam: subject.exam ?? null,

        teacherComment: subject.teacherComment || "",
      })),
    );

    /*
     * Validate complete subject scores.
     */
    if (!hasCompleteSubjectScores(subjectResults)) {
      return sendError(
        res,
        400,
        "All offered subject scores must be completed before publication.",
      );
    }

    subjectResults.forEach((subject) => {
      validateCompleteSubjectScore(subject);
    });

    /*
     * Validate all required assessment
     * information again.
     */
    try {
      validateCompleteAssessment(result);
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Recalculate before publication as the
     * final server-side integrity check.
     *
     * Third Term again requires approved or
     * published First and Second Term results.
     */
    let calculated;

    try {
      calculated = await buildCalculatedResult({
        term: result.term,

        subjectResults,

        student,

        academicSession,

        requirePreviousTerms: result.term === "third",
      });
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    /*
     * Update calculated values one final time.
     */
    result.subjectResults = calculated.subjectResults;

    result.totalScore = calculated.totalScore;

    result.totalObtainableMarks = calculated.totalObtainableMarks;

    result.overallPercentage = calculated.overallPercentage;

    result.performanceComment = calculated.performanceComment;

    result.promotionStatus = calculated.promotionStatus;

    /*
     * Keep the Principal's existing final
     * decision.
     */
    if (result.term !== "third") {
      result.principalDecision = "pending";
    }

    /*
     * Refresh the term dates from the
     * authoritative academic session.
     */
    result.termDates = buildTermDates(termConfiguration);

    /*
     * Publish.
     */
    result.status = "published";

    result.publishedBy = getAdminId(req);

    result.publishedAt = new Date();

    result.updatedBy = getAdminId(req);

    await result.save();

    /*
     * Audit log.
     */
    await createResultAuditLog({
      req,

      action: "PUBLISH",

      description: `${req.admin.fullName} published the ${result.term} term result for student ${student.studentId}.`,
    });

    /*
     * Activity log.
     */
    await createResultActivityLog({
      req,

      action: "PUBLISH_RESULT",

      studentId: student.studentId,

      details: `Published ${result.term} term result. Student can now access the result.`,
    });

    return res.status(200).json({
      success: true,

      message: "Result published successfully.",

      result,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to publish result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET MY PUBLISHED RESULTS
|--------------------------------------------------------------------------
|
| GET /results/my
|
| Student endpoint.
|
| IMPORTANT:
| The authenticated student's identity comes
| from req.student.
|
| The browser cannot choose another student's
| ID to access results.
|
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| RESULT CORRECTION WORKFLOW
|--------------------------------------------------------------------------
|
| A correction is stored in ResultRevision, never directly in the
| official Result document while it is being reviewed.
|
| Workflow:
| draft -> submitted -> approved -> published
|                    \-> rejected -> draft (after editing)
|
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| BUILD CORRECTION INPUT FROM AN EXISTING RESULT
|--------------------------------------------------------------------------
*/

const buildCorrectionInputFromResult = (result, student, academicSession) => {
  return {
    studentId: student.studentId,
    academicSessionId: academicSession._id.toString(),
    term: result.term,

    subjectResults: result.subjectResults.map((item) => ({
      subjectId: (
        item.subject?._id ||
        item.subject ||
        item.subjectId
      ).toString(),

      offered: Boolean(item.offered),
      ca1: item.ca1 ?? null,
      ca2: item.ca2 ?? null,
      exam: item.exam ?? null,
      teacherComment: item.teacherComment || "",
    })),

    attendance: result.attendance?.toObject
      ? result.attendance.toObject()
      : result.attendance,

    affectiveDomain: result.affectiveDomain?.toObject
      ? result.affectiveDomain.toObject()
      : result.affectiveDomain,

    psychomotorDomain: result.psychomotorDomain?.toObject
      ? result.psychomotorDomain.toObject()
      : result.psychomotorDomain,

    conduct: result.conduct,
    specialReport: result.specialReport || "",

    sports:
      result.sports?.map((item) => (item.toObject ? item.toObject() : item)) ||
      [],

    clubs:
      result.clubs?.map((item) => (item.toObject ? item.toObject() : item)) ||
      [],

    comments: {
      classTeacher: result.comments?.classTeacher || "",
    },

    principalDecision: result.principalDecision || "pending",
  };
};

/*
|--------------------------------------------------------------------------
| MERGE CORRECTION INPUT
|--------------------------------------------------------------------------
|
| Only assessment fields are editable.
| Student, session and term identity cannot be changed.
|
|--------------------------------------------------------------------------
*/

const mergeCorrectionInput = (existing, incoming = {}) => {
  const merged = {
    ...existing,

    subjectResults: incoming.subjectResults ?? existing.subjectResults,

    attendance: {
      ...(existing.attendance || {}),
      ...(incoming.attendance || {}),
    },

    affectiveDomain: {
      ...(existing.affectiveDomain || {}),
      ...(incoming.affectiveDomain || {}),
    },

    psychomotorDomain: {
      ...(existing.psychomotorDomain || {}),
      ...(incoming.psychomotorDomain || {}),
    },

    comments: {
      ...(existing.comments || {}),
      ...(incoming.comments || {}),
    },

    conduct: incoming.conduct ?? existing.conduct,

    specialReport: incoming.specialReport ?? existing.specialReport,

    sports: incoming.sports ?? existing.sports,

    clubs: incoming.clubs ?? existing.clubs,

    principalDecision: incoming.principalDecision ?? existing.principalDecision,
  };

  // These values are always retained from the original result.
  merged.studentId = existing.studentId;
  merged.academicSessionId = existing.academicSessionId;
  merged.term = existing.term;

  return merged;
};

/*
|--------------------------------------------------------------------------
| BUILD AND VALIDATE A CORRECTION
|--------------------------------------------------------------------------
*/

const buildValidatedCorrection = async (
  revision,
  student,
  academicSession,
  { requireComplete = false } = {},
) => {
  const termConfiguration = resolveTermConfiguration(
    academicSession,
    revision.term,
  );

  const payload = await buildResultPayload({
    body: revision.proposedData,

    student,

    academicSession,

    termConfiguration,

    requireCompleteCalculation: requireComplete,

    requirePreviousTerms: requireComplete && revision.term === "third",
  });

  if (requireComplete) {
    validateCompleteAssessment(payload);

    if (!hasCompleteSubjectScores(payload.subjectResults)) {
      throw createControllerError(
        "All offered subject scores must be completed before this correction can proceed.",
        400,
      );
    }
  }

  return payload;
};

/*
|--------------------------------------------------------------------------
| FIND RESULT REVISION
|--------------------------------------------------------------------------
*/

const findResultRevisionById = async (revisionId) => {
  if (!revisionId || !isValidObjectId(revisionId)) {
    throw createControllerError("Invalid correction ID.", 400);
  }

  const revision = await ResultRevision.findById(revisionId);

  if (!revision) {
    throw createControllerError("Result correction not found.", 404);
  }

  return revision;
};

/*
|--------------------------------------------------------------------------
| CREATE RESULT CORRECTION
|--------------------------------------------------------------------------
|
| POST /results/:id/corrections
|
| Only an already-published result can be corrected.
|
|--------------------------------------------------------------------------
*/

exports.createResultCorrection = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    if (result.status !== "published") {
      return sendError(
        res,
        409,
        "Only published results can be corrected through this workflow.",
      );
    }

    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

    if (reason.length < 5) {
      return sendError(
        res,
        400,
        "Please provide a correction reason of at least 5 characters.",
      );
    }

    if (reason.length > 1000) {
      return sendError(
        res,
        400,
        "The correction reason cannot exceed 1000 characters.",
      );
    }

    const existingActiveRevision = await ResultRevision.findOne({
      result: result._id,
      isActive: true,
    });

    if (existingActiveRevision) {
      return sendError(
        res,
        409,
        "An active correction already exists for this result. Complete or cancel that correction before starting another.",
      );
    }

    const student = await Student.findById(result.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this result no longer exists.",
      );
    }

    const academicSession = await AcademicSession.findById(
      result.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this result no longer exists.",
      );
    }

    const revisionNumber =
      (await ResultRevision.countDocuments({
        result: result._id,
      })) + 1;

    const proposedData = buildCorrectionInputFromResult(
      result,
      student,
      academicSession,
    );

    const revision = await ResultRevision.create({
      result: result._id,
      student: result.student,
      academicSession: result.academicSession,
      term: result.term,
      revisionNumber,

      originalSnapshot: result.toObject({
        depopulate: true,
      }),

      proposedData,

      reason,

      status: "draft",
      isActive: true,

      createdBy: getAdminId(req),
      updatedBy: getAdminId(req),

      events: [
        {
          action: "created",
          performedBy: getAdminId(req),
          note: reason,
        },
      ],
    });

    await createResultAuditLog({
      req,
      action: "CREATE_RESULT_CORRECTION",
      description: `${req.admin.fullName} initiated correction revision ${revisionNumber} for the published ${result.term} term result of student ${student.studentId}. Reason: ${reason}`,
    });

    await createResultActivityLog({
      req,
      action: "CREATE_RESULT_CORRECTION",
      studentId: student.studentId,
      details: `Initiated correction revision ${revisionNumber} for the published ${result.term} term result.`,
    });

    return res.status(201).json({
      success: true,
      message: "Result correction draft created successfully.",
      revision,
    });
  } catch (error) {
    if (error.code === 11000) {
      return sendError(
        res,
        409,
        "An active correction already exists for this result.",
      );
    }

    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to create result correction.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| ADMIN SUBJECT RESULT CORRECTION REQUESTS
|--------------------------------------------------------------------------
|
| These endpoints allow administrators to review individual
| subject correction requests submitted by teachers.
|
| Accepting a request updates only the matching subject score
| in the parent ResultRevision.
|
| It does NOT approve or publish the result.
|--------------------------------------------------------------------------
*/

const populateAdminSubjectCorrectionRequest = (query) =>
  query
    .populate("result", "status term academicSession")
    .populate("student", "studentId firstName lastName otherName currentClass")
    .populate("subject", "name code")
    .populate("academicSession", "name")
    .populate("originalSubmittingTeacher", "fullName employeeId")
    .populate("submittedByTeacher", "fullName employeeId")
    .populate("requestedBy", "fullName email")
    .populate("reviewedBy", "fullName email");

/*
|--------------------------------------------------------------------------
| GET ALL SUBJECT CORRECTION REQUESTS
|--------------------------------------------------------------------------
|
| GET /subject-result-correction-requests
|
| Optional query filters:
| status, resultId, studentId, sessionId, term
|--------------------------------------------------------------------------
*/

exports.getSubjectResultCorrectionRequests = asyncHandler(async (req, res) => {
  const allowedStatuses = [
    "pending_teacher",
    "submitted",
    "accepted",
    "returned",
    "cancelled",
  ];

  const { status, resultId, studentId, sessionId, term } = req.query;

  const filter = {
    isActive: true,
  };

  if (status) {
    if (!allowedStatuses.includes(status)) {
      return sendError(res, 400, "Invalid subject correction request status.");
    }

    filter.status = status;
  }

  if (resultId) {
    if (!isValidObjectId(resultId)) {
      return sendError(res, 400, "Invalid result ID.");
    }

    filter.result = resultId;
  }

  if (studentId) {
    if (!isValidObjectId(studentId)) {
      return sendError(res, 400, "Invalid student ID.");
    }

    filter.student = studentId;
  }

  if (sessionId) {
    if (!isValidObjectId(sessionId)) {
      return sendError(res, 400, "Invalid academic session ID.");
    }

    filter.academicSession = sessionId;
  }

  if (term) {
    if (!["first", "second", "third"].includes(term)) {
      return sendError(res, 400, "Invalid academic term.");
    }

    filter.term = term;
  }

  const requests = await populateAdminSubjectCorrectionRequest(
    SubjectResultCorrectionRequest.find(filter).sort({
      requestedAt: -1,
      createdAt: -1,
    }),
  );

  return res.status(200).json({
    success: true,
    count: requests.length,
    requests,
  });
});

/*
|--------------------------------------------------------------------------
| GET ONE SUBJECT CORRECTION REQUEST
|--------------------------------------------------------------------------
|
| GET /subject-result-correction-requests/:requestId
|--------------------------------------------------------------------------
*/

exports.getSubjectResultCorrectionRequest = asyncHandler(async (req, res) => {
  const { requestId } = req.params;

  if (!isValidObjectId(requestId)) {
    return sendError(res, 400, "Invalid correction request ID.");
  }

  const correctionRequest = await populateAdminSubjectCorrectionRequest(
    SubjectResultCorrectionRequest.findOne({
      _id: requestId,
      isActive: true,
    }),
  );

  if (!correctionRequest) {
    return sendError(res, 404, "Subject correction request not found.");
  }

  const revision = await ResultRevision.findById(
    correctionRequest.resultRevision,
  ).select("revisionNumber correctionSource status isActive");

  return res.status(200).json({
    success: true,
    request: correctionRequest,
    revision,
  });
});

/*
|--------------------------------------------------------------------------
| ACCEPT TEACHER SUBJECT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /subject-result-correction-requests/:requestId/accept
|
| Optional body:
| {
|   adminReviewNote: "Reviewed and accepted."
| }
|--------------------------------------------------------------------------
*/

exports.acceptSubjectResultCorrectionRequest = asyncHandler(
  async (req, res) => {
    const adminId = getAdminId(req);

    if (!adminId) {
      return sendError(res, 401, "Administrator authentication is required.");
    }

    const { requestId } = req.params;

    if (!isValidObjectId(requestId)) {
      return sendError(res, 400, "Invalid correction request ID.");
    }

    const adminReviewNote =
      typeof req.body?.adminReviewNote === "string"
        ? req.body.adminReviewNote.trim()
        : "";

    if (adminReviewNote.length > 2000) {
      return sendError(
        res,
        400,
        "Admin review note cannot exceed 2000 characters.",
      );
    }

    const session = await mongoose.startSession();

    let acceptedRequest;
    let student;

    try {
      await session.withTransaction(async () => {
        acceptedRequest = undefined;
        student = undefined;
        /*
         * 1. Find the active correction request.
         */

        const correctionRequest = await SubjectResultCorrectionRequest.findOne({
          _id: requestId,
          isActive: true,
        }).session(session);

        if (!correctionRequest) {
          throw createControllerError(
            "Subject correction request not found.",
            404,
          );
        }

        if (correctionRequest.status !== "submitted") {
          throw createControllerError(
            "Only teacher-submitted correction requests can be accepted.",
            409,
          );
        }

        /*
         * 2. Find the parent correction revision.
         */

        const revision = await ResultRevision.findOne({
          _id: correctionRequest.resultRevision,
          result: correctionRequest.result,
          correctionSource: "subject_teacher",
          isActive: true,
          status: {
            $in: ["draft", "rejected"],
          },
        }).session(session);

        if (!revision) {
          throw createControllerError(
            "The parent correction package is no longer open for administrator review.",
            409,
          );
        }

        /*
         * 3. Confirm the original result is still published.
         */

        const officialResult = await Result.findById(
          correctionRequest.result,
        ).session(session);

        if (!officialResult || officialResult.status !== "published") {
          throw createControllerError(
            "The original published result is no longer available for correction.",
            409,
          );
        }

        /*
         * 4. Prevent corrections against an outdated result.
         */

        const originalUpdatedAt = revision.originalSnapshot?.updatedAt
          ? new Date(revision.originalSnapshot.updatedAt).getTime()
          : null;

        const currentUpdatedAt = officialResult.updatedAt
          ? new Date(officialResult.updatedAt).getTime()
          : null;

        if (
          originalUpdatedAt === null ||
          currentUpdatedAt === null ||
          originalUpdatedAt !== currentUpdatedAt
        ) {
          throw createControllerError(
            "The official result has changed since this correction was initiated. Review the latest result before accepting this request.",
            409,
          );
        }

        /*
         * 5. Validate the teacher's submission.
         */

        const proposedScore = correctionRequest.proposedScore;

        if (
          !proposedScore ||
          typeof correctionRequest.teacherReason !== "string" ||
          correctionRequest.teacherReason.trim().length < 5
        ) {
          throw createControllerError(
            "The teacher's proposed score or explanation is incomplete.",
            400,
          );
        }

        /*
         * 6. Find the matching subject in the parent revision.
         */

        const subjectResults = Array.isArray(
          revision.proposedData?.subjectResults,
        )
          ? [...revision.proposedData.subjectResults]
          : [];

        const subjectIndex = subjectResults.findIndex((item) => {
          const subjectId = item.subjectId || item.subject?._id || item.subject;

          return (
            subjectId &&
            subjectId.toString() === correctionRequest.subject.toString()
          );
        });

        if (subjectIndex === -1) {
          throw createControllerError(
            "The requested subject could not be found in the parent correction data.",
            409,
          );
        }

        /*
         * 7. Merge only the teacher's proposed subject score.
         *
         * Other subjects and result fields remain unchanged.
         */

        subjectResults[subjectIndex] = {
          ...subjectResults[subjectIndex],

          offered: proposedScore.offered !== false,

          ca1: proposedScore.offered === false ? null : proposedScore.ca1,

          ca2: proposedScore.offered === false ? null : proposedScore.ca2,

          exam: proposedScore.offered === false ? null : proposedScore.exam,

          teacherComment: proposedScore.teacherComment || "",
        };

        revision.proposedData = {
          ...revision.proposedData,
          subjectResults,
        };

        revision.markModified("proposedData");

        revision.updatedBy = adminId;

        revision.events.push({
          action: "updated",
          performedBy: adminId,
          note: `Accepted teacher correction for subject ${correctionRequest.subject}.`,
        });

        /*
         * 8. Update the individual correction request.
         */

        correctionRequest.status = "accepted";
        correctionRequest.adminReviewNote = adminReviewNote;
        correctionRequest.reviewedBy = adminId;
        correctionRequest.reviewedAt = new Date();

        correctionRequest.events.push({
          action: "accepted",
          actorType: "admin",
          performedByAdmin: adminId,
          note: adminReviewNote,
          performedAt: new Date(),
        });

        /*
         * Save both documents in the same transaction.
         */

        await revision.save({
          session,
        });

        await correctionRequest.save({
          session,
        });

        acceptedRequest = correctionRequest;

        student = await Student.findById(correctionRequest.student)
          .select("studentId")
          .session(session);
      });

      /*
       * 9. Record audit and activity logs.
       */

      await createResultAuditLog({
        req,
        action: "ACCEPT_SUBJECT_RESULT_CORRECTION",
        description:
          `${req.admin.fullName} accepted teacher-submitted ` +
          `subject correction request ${acceptedRequest._id}.`,
      });

      if (student) {
        await createResultActivityLog({
          req,
          action: "ACCEPT_SUBJECT_RESULT_CORRECTION",
          studentId: student.studentId,
          details: "Accepted a teacher-submitted subject score correction.",
        });
      }

      /*
       * 10. Return the updated request.
       */

      const populatedRequest = await populateAdminSubjectCorrectionRequest(
        SubjectResultCorrectionRequest.findById(acceptedRequest._id),
      );

      return res.status(200).json({
        success: true,
        message:
          "Teacher correction accepted and added to the parent correction draft. The result has not been approved or published.",
        request: populatedRequest,
      });
    } catch (error) {
      return sendError(
        res,
        error.statusCode || 500,
        error.message || "Unable to accept subject correction request.",
      );
    } finally {
      await session.endSession();
    }
  },
);

/*
|--------------------------------------------------------------------------
| RETURN TEACHER SUBJECT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /subject-result-correction-requests/:requestId/return
|
| Required body:
| {
|   adminReviewNote: "Please review the examination score."
| }
|--------------------------------------------------------------------------
*/

exports.returnSubjectResultCorrectionRequest = asyncHandler(
  async (req, res) => {
    const adminId = getAdminId(req);

    if (!adminId) {
      return sendError(res, 401, "Administrator authentication is required.");
    }

    const { requestId } = req.params;

    if (!isValidObjectId(requestId)) {
      return sendError(res, 400, "Invalid correction request ID.");
    }

    const adminReviewNote =
      typeof req.body?.adminReviewNote === "string"
        ? req.body.adminReviewNote.trim()
        : "";

    if (adminReviewNote.length < 5 || adminReviewNote.length > 2000) {
      return sendError(
        res,
        400,
        "Please provide a return note between 5 and 2000 characters.",
      );
    }

    const session = await mongoose.startSession();

    let returnedRequest;
    let student;

    try {
      await session.withTransaction(async () => {
        returnedRequest = undefined;
        student = undefined;
        /*
         * 1. Find the active correction request.
         */

        const correctionRequest = await SubjectResultCorrectionRequest.findOne({
          _id: requestId,
          isActive: true,
        }).session(session);

        if (!correctionRequest) {
          throw createControllerError(
            "Subject correction request not found.",
            404,
          );
        }

        if (correctionRequest.status !== "submitted") {
          throw createControllerError(
            "Only teacher-submitted correction requests can be returned.",
            409,
          );
        }

        /*
         * 2. Confirm the parent revision is still open.
         */

        const revision = await ResultRevision.findOne({
          _id: correctionRequest.resultRevision,
          result: correctionRequest.result,
          correctionSource: "subject_teacher",
          isActive: true,
          status: {
            $in: ["draft", "rejected"],
          },
        }).session(session);

        if (!revision) {
          throw createControllerError(
            "The parent correction package is no longer open for administrator review.",
            409,
          );
        }

        /*
         * 3. Return the request to its original teacher.
         */

        correctionRequest.status = "returned";
        correctionRequest.adminReviewNote = adminReviewNote;
        correctionRequest.reviewedBy = adminId;
        correctionRequest.reviewedAt = new Date();

        correctionRequest.events.push({
          action: "returned",
          actorType: "admin",
          performedByAdmin: adminId,
          note: adminReviewNote,
          performedAt: new Date(),
        });

        await correctionRequest.save({
          session,
        });

        returnedRequest = correctionRequest;

        student = await Student.findById(correctionRequest.student)
          .select("studentId")
          .session(session);
      });

      /*
       * 4. Record audit and activity logs.
       */

      await createResultAuditLog({
        req,
        action: "RETURN_SUBJECT_RESULT_CORRECTION",
        description:
          `${req.admin.fullName} returned subject correction ` +
          `request ${returnedRequest._id} to its submitting teacher. ` +
          `Note: ${adminReviewNote}`,
      });

      if (student) {
        await createResultActivityLog({
          req,
          action: "RETURN_SUBJECT_RESULT_CORRECTION",
          studentId: student.studentId,
          details:
            "Returned a subject score correction request to the submitting teacher.",
        });
      }

      /*
       * 5. Return the updated request.
       */

      const populatedRequest = await populateAdminSubjectCorrectionRequest(
        SubjectResultCorrectionRequest.findById(returnedRequest._id),
      );

      return res.status(200).json({
        success: true,
        message: "Correction request returned to the original subject teacher.",
        request: populatedRequest,
      });
    } catch (error) {
      return sendError(
        res,
        error.statusCode || 500,
        error.message || "Unable to return subject correction request.",
      );
    } finally {
      await session.endSession();
    }
  },
);

/*
|--------------------------------------------------------------------------
| CREATE SUBJECT RESULT CORRECTION REQUEST
|--------------------------------------------------------------------------
|
| POST /results/:id/subject-corrections
|
| Creates an individual correction request for one student
| and one subject within an already-published result.
|
| The original submitting teacher is resolved from the
| approved SubjectResultSubmission.
|
| The official Result is never modified here.
|
|--------------------------------------------------------------------------
*/

exports.createSubjectResultCorrectionRequest = asyncHandler(
  async (req, res) => {
    let dbSession;

    try {
      const adminId = getAdminId(req);

      if (!adminId) {
        return sendError(res, 401, "Administrator authentication is required.");
      }

      /*
       * 1. Resolve the published result.
       *
       * This initial read establishes the version against
       * which the transaction will validate the result.
       */
      const result = await findResultById(req.params.id);

      if (result.status !== "published") {
        return sendError(
          res,
          409,
          "Subject corrections can only be requested for published results.",
        );
      }

      const initialUpdatedAt = result.updatedAt
        ? new Date(result.updatedAt).getTime()
        : null;

      if (initialUpdatedAt === null || !Number.isFinite(initialUpdatedAt)) {
        return sendError(
          res,
          409,
          "The published result has no valid update timestamp. The correction request cannot be created safely.",
        );
      }

      /*
       * 2. Validate the requested subject.
       */
      const { subjectId } = req.body;

      if (!subjectId || !isValidObjectId(subjectId)) {
        return sendError(res, 400, "A valid subject ID is required.");
      }

      const resultSubject = result.subjectResults.find(
        (item) => item.subject.toString() === subjectId.toString(),
      );

      if (!resultSubject) {
        return sendError(
          res,
          404,
          "The selected subject is not part of this student's published result.",
        );
      }

      /*
       * 3. Validate the correction reason.
       */
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

      if (reason.length < 5 || reason.length > 1000) {
        return sendError(
          res,
          400,
          "The correction reason must be between 5 and 1000 characters.",
        );
      }

      /*
       * 4. Resolve the student and academic session.
       */
      const [student, academicSession] = await Promise.all([
        Student.findById(result.student),
        AcademicSession.findById(result.academicSession),
      ]);

      if (!student) {
        return sendError(
          res,
          404,
          "The student associated with this result no longer exists.",
        );
      }

      if (!academicSession) {
        return sendError(
          res,
          404,
          "The academic session associated with this result no longer exists.",
        );
      }

      /*
       * 5. Find the approved teacher submission containing
       *    this exact student and subject.
       *
       * We match the result's historical class snapshot.
       * We do not depend on the student's current class or
       * department because those may have changed since
       * the published result was created.
       */
      const submissions = await SubjectResultSubmission.find({
        academicSession: result.academicSession,
        term: result.term,
        status: "approved",
        "studentResults.student": student._id,
      }).populate({
        path: "allocation",
        populate: [
          {
            path: "schoolClass",
            select: "name",
          },
          {
            path: "department",
            select: "name",
          },
          {
            path: "subject",
            select: "name code",
          },
        ],
      });

      const matchingSubmissions = [];

      for (const submission of submissions) {
        const allocation = submission.allocation;

        if (!allocation || !allocation.subject || !allocation.schoolClass) {
          continue;
        }

        const sameSubject =
          allocation.subject._id.toString() === subjectId.toString();

        const sameHistoricalClass =
          allocation.schoolClass.name === result.currentClass;

        if (!sameSubject || !sameHistoricalClass) {
          continue;
        }

        const studentScore = submission.studentResults.find(
          (item) => item.student.toString() === student._id.toString(),
        );

        if (!studentScore) {
          continue;
        }

        matchingSubmissions.push({
          submission,
          allocation,
          studentScore,
        });
      }

      if (matchingSubmissions.length === 0) {
        return sendError(
          res,
          404,
          "No approved original teacher submission was found for this student and subject.",
        );
      }

      /*
       * Never guess when multiple department allocations
       * or submissions match the same student and subject.
       */
      if (matchingSubmissions.length > 1) {
        return sendError(
          res,
          409,
          "Multiple original teacher submissions match this subject. The correction must be resolved manually before a request can be created.",
        );
      }

      const { submission, allocation, studentScore } = matchingSubmissions[0];

      /*
       * 6. Confirm that the original submission identifies
       *    the teacher who actually submitted it.
       *
       * Do not silently fall back to the current assignment.
       */
      if (!submission.submittedByTeacher) {
        return sendError(
          res,
          409,
          "The original submission has no recorded submitting teacher. This correction request cannot be routed safely.",
        );
      }

      /*
       * 7. Resolve the original responsibility.
       */
      const responsibility = await SubjectResultResponsibility.findById(
        submission.responsibility,
      );

      if (!responsibility) {
        return sendError(
          res,
          404,
          "The original subject result responsibility could not be found.",
        );
      }

      const responsibilityMatches =
        responsibility.allocation.toString() === allocation._id.toString() &&
        responsibility.academicSession.toString() ===
          result.academicSession.toString() &&
        responsibility.term === result.term;

      if (!responsibilityMatches) {
        return sendError(
          res,
          409,
          "The original submission's responsibility does not match the published result.",
        );
      }

      /*
       * 8. Resolve the original teacher assignment.
       *
       * The responsibility may have been reassigned after
       * the original submission.
       *
       * Search both its current assignment and its recorded
       * assignment history. Select the assignment belonging
       * to submittedByTeacher, not necessarily the current owner.
       */
      const assignmentIds = [
        responsibility.teacherAssignment,
        ...(responsibility.assignmentHistory || []).map(
          (item) => item.teacherAssignment,
        ),
      ]
        .filter(Boolean)
        .map((id) => id.toString());

      const uniqueAssignmentIds = [...new Set(assignmentIds)];

      const historicalAssignments = await TeacherAssignment.find({
        _id: { $in: uniqueAssignmentIds },
        allocation: allocation._id,
        academicSession: result.academicSession,
      })
        .select("teacher allocation academicSession")
        .lean();

      const originalAssignments = historicalAssignments.filter(
        (assignment) =>
          assignment.teacher.toString() ===
          submission.submittedByTeacher.toString(),
      );

      if (originalAssignments.length !== 1) {
        return sendError(
          res,
          409,
          "The original teacher assignment could not be identified uniquely from the responsibility history.",
        );
      }

      const originalTeacherAssignment = originalAssignments[0];

      /*
       * 9. Resolve the original submitting teacher.
       */
      const originalTeacher = await Teacher.findById(
        submission.submittedByTeacher,
      ).select("fullName isActive");

      if (!originalTeacher) {
        return sendError(
          res,
          404,
          "The original submitting teacher account could not be found.",
        );
      }

      if (!originalTeacher.isActive) {
        return sendError(
          res,
          409,
          "The original submitting teacher account is inactive. Reactivate the account before routing this correction request.",
        );
      }

      /*
       * 10. Create or reuse the parent ResultRevision
       *     and create the individual request atomically.
       *
       * IMPORTANT:
       * The official result is re-fetched inside the transaction.
       * All correction data is then built from that fresh result.
       *
       * A subject-teacher revision can accept additional
       * individual requests only while it remains a draft.
       *
       * An administrator-managed revision must never be
       * reused by this workflow.
       */
      dbSession = await mongoose.startSession();

      let createdRevision = null;
      let createdRequest = null;
      let revisionWasCreated = false;

      await dbSession.withTransaction(async () => {
        // Reset callback state because MongoDB may retry the transaction.
        createdRevision = null;
        createdRequest = null;
        revisionWasCreated = false;
        /*
         * Re-fetch the official result within the transaction.
         */
        const freshResult = await Result.findById(result._id).session(
          dbSession,
        );

        if (!freshResult) {
          throw createControllerError("Result not found.", 404);
        }

        if (freshResult.status !== "published") {
          throw createControllerError(
            "Subject corrections can only be requested for published results.",
            409,
          );
        }

        /*
         * Strict optimistic concurrency check.
         *
         * Both timestamps must exist and must match.
         * Missing timestamps are not treated as a safe match.
         */
        const freshUpdatedAt = freshResult.updatedAt
          ? new Date(freshResult.updatedAt).getTime()
          : null;

        if (
          freshUpdatedAt === null ||
          !Number.isFinite(freshUpdatedAt) ||
          initialUpdatedAt !== freshUpdatedAt
        ) {
          throw createControllerError(
            "The published result has changed since it was loaded. Refresh the result and review the latest information before creating this correction request.",
            409,
          );
        }

        /*
         * Re-resolve the requested subject from the fresh result.
         * Never use the pre-transaction subject score as the
         * authoritative correction snapshot.
         */
        const freshResultSubject = freshResult.subjectResults.find(
          (item) => item.subject.toString() === subjectId.toString(),
        );

        if (!freshResultSubject) {
          throw createControllerError(
            "The selected subject is no longer part of this student's published result.",
            409,
          );
        }

        /*
         * Use the latest published score as the original score.
         *
         * This also supports future corrections after an earlier
         * correction has already been approved and published.
         */
        const originalScore = {
          offered: freshResultSubject.offered !== false,
          ca1: freshResultSubject.ca1 ?? null,
          ca2: freshResultSubject.ca2 ?? null,
          exam: freshResultSubject.exam ?? null,
          teacherComment: freshResultSubject.teacherComment || "",
        };

        const existingRevision = await ResultRevision.findOne({
          result: freshResult._id,
          isActive: true,
        }).session(dbSession);

        let revision;

        if (existingRevision) {
          if (existingRevision.correctionSource !== "subject_teacher") {
            throw createControllerError(
              "An administrator-managed correction is already active for this result. Complete it before starting a subject-teacher correction.",
              409,
            );
          }

          if (existingRevision.status !== "draft") {
            throw createControllerError(
              "The existing subject-teacher correction revision is no longer accepting new requests.",
              409,
            );
          }

          /*
           * Confirm the official result has not changed
           * since the parent correction revision was opened.
           *
           * Both timestamps must exist and match.
           */
          const originalUpdatedAt = existingRevision.originalSnapshot?.updatedAt
            ? new Date(existingRevision.originalSnapshot.updatedAt).getTime()
            : null;

          if (
            originalUpdatedAt === null ||
            !Number.isFinite(originalUpdatedAt) ||
            freshUpdatedAt !== originalUpdatedAt
          ) {
            throw createControllerError(
              "The published result has changed since the correction revision was opened. Review the latest result before continuing.",
              409,
            );
          }

          revision = existingRevision;
        } else {
          const revisionNumber =
            (await ResultRevision.countDocuments({
              result: freshResult._id,
            }).session(dbSession)) + 1;

          const proposedData = buildCorrectionInputFromResult(
            freshResult,
            student,
            academicSession,
          );

          const [newRevision] = await ResultRevision.create(
            [
              {
                result: freshResult._id,
                student: freshResult.student,
                academicSession: freshResult.academicSession,
                term: freshResult.term,
                revisionNumber,

                correctionSource: "subject_teacher",

                originalSnapshot: freshResult.toObject({
                  depopulate: true,
                }),

                proposedData,

                reason,

                status: "draft",
                isActive: true,

                createdBy: adminId,
                updatedBy: adminId,

                events: [
                  {
                    action: "created",
                    performedBy: adminId,
                    note: `Subject-teacher correction workflow initiated. ${reason}`,
                  },
                ],
              },
            ],
            { session: dbSession },
          );

          revision = newRevision;
          revisionWasCreated = true;
        }

        /*
         * Prevent another active request for the same
         * subject within this parent revision.
         */
        const existingRequest = await SubjectResultCorrectionRequest.findOne({
          resultRevision: revision._id,
          subject: subjectId,
          isActive: true,
        }).session(dbSession);

        if (existingRequest) {
          throw createControllerError(
            "An active correction request already exists for this subject in this result revision.",
            409,
          );
        }

        /*
         * 11. Create the individual subject correction request.
         *
         * The request and parent revision are committed together.
         */
        const [newRequest] = await SubjectResultCorrectionRequest.create(
          [
            {
              resultRevision: revision._id,
              result: freshResult._id,
              student: student._id,
              academicSession: freshResult.academicSession,
              term: freshResult.term,
              subject: subjectId,

              allocation: allocation._id,

              submission: submission._id,
              submissionStudentResult: studentScore._id,

              responsibility: responsibility._id,

              originalSubmittingTeacher: originalTeacher._id,
              originalTeacherAssignment: originalTeacherAssignment._id,
              originalTeacherName: originalTeacher.fullName || "",

              originalScore,
              proposedScore: null,

              requestReason: reason,

              status: "pending_teacher",
              isActive: true,

              requestedBy: adminId,
              requestedAt: new Date(),

              events: [
                {
                  action: "created",
                  actorType: "admin",
                  performedByAdmin: adminId,
                  note: reason,
                },
              ],
            },
          ],
          { session: dbSession },
        );

        /*
         * If this is an existing parent revision,
         * record the additional request in its history.
         */
        if (!revisionWasCreated) {
          revision.updatedBy = adminId;

          revision.events.push({
            action: "updated",
            performedBy: adminId,
            note: `Added a subject correction request for ${allocation.subject.name}.`,
          });

          await revision.save({ session: dbSession });
        }

        createdRevision = revision;
        createdRequest = newRequest;
      });

      /*
       * 12. Close the database session.
       */
      await dbSession.endSession();
      dbSession = null;

      /*
       * 13. Audit the successful request creation.
       */
      await createResultAuditLog({
        req,
        action: "CREATE_SUBJECT_RESULT_CORRECTION_REQUEST",
        description:
          `${req.admin?.fullName || "Administrator"} created a correction request for ` +
          `${allocation.subject.name}, student ${student.studentId}, ` +
          `teacher ${originalTeacher.fullName || originalTeacher._id}.`,
      });

      await createResultActivityLog({
        req,
        action: "CREATE_SUBJECT_RESULT_CORRECTION_REQUEST",
        studentId: student.studentId,
        details:
          `Created a subject correction request for ${allocation.subject.name}. ` +
          `The request was routed to ${originalTeacher.fullName || "the original submitting teacher"}.`,
      });

      return res.status(201).json({
        success: true,
        message: "Subject correction request created successfully.",
        revision: createdRevision,
        correctionRequest: createdRequest,
        routing: {
          teacherId: originalTeacher._id,
          teacherName: originalTeacher.fullName,
          subjectId: allocation.subject._id,
          subjectName: allocation.subject.name,
          allocationId: allocation._id,
        },
      });
    } catch (error) {
      if (dbSession) {
        await dbSession.endSession();
      }

      if (error.code === 11000) {
        return sendError(
          res,
          409,
          "An active correction request or revision already exists for this result and subject.",
        );
      }

      return sendError(
        res,
        error.statusCode || 500,
        error.message || "Unable to create subject correction request.",
      );
    }
  },
);

/*
|--------------------------------------------------------------------------
| GET ACTIVE RESULT CORRECTION
|--------------------------------------------------------------------------
|
| GET /results/:id/corrections/active
|
|--------------------------------------------------------------------------
*/

exports.getActiveResultCorrection = asyncHandler(async (req, res) => {
  try {
    const result = await findResultById(req.params.id);

    const revision = await ResultRevision.findOne({
      result: result._id,
      isActive: true,
    })
      .populate({
        path: "createdBy",
        select: "fullName email",
      })
      .populate({
        path: "updatedBy",
        select: "fullName email",
      })
      .populate({
        path: "submittedBy",
        select: "fullName email",
      })
      .populate({
        path: "approvedBy",
        select: "fullName email",
      });

    if (!revision) {
      return sendError(
        res,
        404,
        "There is no active correction for this result.",
      );
    }

    return res.status(200).json({
      success: true,
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch result correction.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET RESULT CORRECTION BY ID
|--------------------------------------------------------------------------
|
| GET /result-corrections/:revisionId
|
|--------------------------------------------------------------------------
*/

exports.getResultCorrection = asyncHandler(async (req, res) => {
  try {
    const revision = await findResultRevisionById(req.params.revisionId);

    await revision.populate([
      {
        path: "result",
      },
      {
        path: "student",
        select: "studentId firstName lastName currentClass",
      },
      {
        path: "academicSession",
        select: "name terms",
      },
      {
        path: "createdBy",
        select: "fullName email",
      },
      {
        path: "updatedBy",
        select: "fullName email",
      },
      {
        path: "submittedBy",
        select: "fullName email",
      },
      {
        path: "approvedBy",
        select: "fullName email",
      },
      {
        path: "rejectedBy",
        select: "fullName email",
      },
      {
        path: "publishedBy",
        select: "fullName email",
      },
    ]);

    return res.status(200).json({
      success: true,
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch result correction.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| UPDATE RESULT CORRECTION
|--------------------------------------------------------------------------
|
| PUT /result-corrections/:revisionId
|
| Draft and rejected corrections can be edited.
|
|--------------------------------------------------------------------------
*/

exports.updateResultCorrection = asyncHandler(async (req, res) => {
  try {
    const revision = await findResultRevisionById(req.params.revisionId);

    /*
     * WORKFLOW PROTECTION
     *
     * Subject-teacher correction revisions must only be
     * modified through their dedicated correction-request
     * workflow.
     *
     * This prevents the generic administrator endpoint
     * from bypassing teacher review and individual
     * subject correction controls.
     *
     * Existing administrator-managed revisions continue
     * through the normal workflow.
     */
    if (revision.correctionSource === "subject_teacher") {
      const correctionRequests = await SubjectResultCorrectionRequest.find({
        resultRevision: revision._id,
        isActive: true,
      });

      if (correctionRequests.length === 0) {
        return sendError(
          res,
          409,
          "This correction package has no active subject correction requests.",
        );
      }

      const unresolvedRequests = correctionRequests.filter(
        (item) => item.status !== "accepted",
      );

      if (unresolvedRequests.length > 0) {
        return sendError(
          res,
          409,
          "Every subject correction request must be accepted by the administrator before submitting the package to the Principal.",
        );
      }
    }
    /*
     * Only draft and rejected corrections can be edited.
     */
    if (!["draft", "rejected"].includes(revision.status)) {
      return sendError(
        res,
        409,
        "Only draft or rejected corrections can be edited.",
      );
    }

    /*
     * Resolve the student.
     */
    const student = await Student.findById(revision.student);

    if (!student) {
      return sendError(
        res,
        404,
        "The student associated with this correction no longer exists.",
      );
    }

    /*
     * Resolve the academic session.
     */
    const academicSession = await AcademicSession.findById(
      revision.academicSession,
    );

    if (!academicSession) {
      return sendError(
        res,
        404,
        "The academic session associated with this correction no longer exists.",
      );
    }

    /*
     * Merge the submitted changes with the existing
     * correction draft.
     */
    const mergedBody = mergeCorrectionInput(revision.proposedData, req.body);

    /*
     * Validate correction reason.
     */
    const reason =
      typeof req.body?.reason === "string"
        ? req.body.reason.trim()
        : revision.reason;

    if (reason.length < 5 || reason.length > 1000) {
      return sendError(
        res,
        400,
        "The correction reason must be between 5 and 1000 characters.",
      );
    }

    /*
     * VALIDATE CORRECTION DATA
     *
     * Resolve subjects against the authoritative Subject
     * collection.
     *
     * Incomplete scores are allowed while saving drafts.
     */
    await buildValidatedCorrection(
      {
        ...revision.toObject(),
        proposedData: mergedBody,
      },
      student,
      academicSession,
      {
        requireComplete: false,
      },
    );

    /*
     * UPDATE CORRECTION
     */
    revision.proposedData = mergedBody;
    revision.reason = reason;

    /*
     * Reset the revision to draft.
     *
     * This is important when editing a previously
     * rejected correction.
     */
    revision.status = "draft";

    revision.rejectionReason = "";
    revision.rejectedBy = null;
    revision.rejectedAt = null;

    revision.principalComment = "";
    revision.approvedBy = null;
    revision.approvedAt = null;

    revision.submittedBy = null;
    revision.submittedAt = null;

    revision.updatedBy = getAdminId(req);

    /*
     * Record the update in the revision history.
     */
    revision.events.push({
      action: "updated",
      performedBy: getAdminId(req),
      note: "Correction draft updated.",
    });

    await revision.save();

    /*
     * AUDIT LOG
     */
    await createResultAuditLog({
      req,
      action: "UPDATE_RESULT_CORRECTION",
      description: `${req.admin.fullName} updated correction revision ${revision.revisionNumber} for result ${revision.result}.`,
    });

    return res.status(200).json({
      success: true,
      message: "Result correction draft updated successfully.",
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to update result correction.",
    );
  }
});

const submitSubjectTeacherCorrectionRevision = async (req, res) => {
  const session = await mongoose.startSession();

  let revision;
  let student;

  try {
    await session.withTransaction(async () => {
      // Reset callback state because MongoDB may retry the transaction.
      revision = undefined;
      student = undefined;
      revision = await ResultRevision.findById(req.params.revisionId).session(
        session,
      );

      if (!revision) {
        throw createControllerError("Result correction not found.", 404);
      }

      if (
        revision.correctionSource !== "subject_teacher" ||
        !revision.isActive
      ) {
        throw createControllerError(
          "This is not an active subject-teacher correction revision.",
          409,
        );
      }

      if (revision.status !== "draft") {
        throw createControllerError(
          "Only a draft subject-teacher correction can be submitted.",
          409,
        );
      }

      /*
       * Every active individual correction request must
       * have been accepted by the administrator.
       */
      const correctionRequests = await SubjectResultCorrectionRequest.find({
        resultRevision: revision._id,
        isActive: true,
      }).session(session);

      if (correctionRequests.length === 0) {
        throw createControllerError(
          "This correction package has no active subject correction requests.",
          409,
        );
      }

      const unresolvedRequests = correctionRequests.filter(
        (item) => item.status !== "accepted",
      );

      if (unresolvedRequests.length > 0) {
        throw createControllerError(
          "All subject correction requests must be accepted by the administrator before submission to the Principal.",
          409,
        );
      }

      student = await Student.findById(revision.student).session(session);

      if (!student) {
        throw createControllerError("Student not found.", 404);
      }

      const academicSession = await AcademicSession.findById(
        revision.academicSession,
      ).session(session);

      if (!academicSession) {
        throw createControllerError("Academic session not found.", 404);
      }

      const officialResult = await Result.findById(revision.result).session(
        session,
      );

      if (!officialResult || officialResult.status !== "published") {
        throw createControllerError(
          "The original published result is no longer available for correction.",
          409,
        );
      }

      /*
       * Reject a correction based on an outdated result.
       */
      const originalUpdatedAt = revision.originalSnapshot?.updatedAt
        ? new Date(revision.originalSnapshot.updatedAt).getTime()
        : null;

      const currentUpdatedAt = officialResult.updatedAt
        ? new Date(officialResult.updatedAt).getTime()
        : null;

      if (
        originalUpdatedAt === null ||
        currentUpdatedAt === null ||
        originalUpdatedAt !== currentUpdatedAt
      ) {
        throw createControllerError(
          "The official result has changed since this correction was initiated. Review the latest result before continuing.",
          409,
        );
      }

      /*
       * Validate the complete proposed result.
       * This recalculates derived result values.
       */
      const validatedPayload = await buildValidatedCorrection(
        revision,
        student,
        academicSession,
        {
          requireComplete: true,
        },
      );

      revision.proposedData = validatedPayload;
      revision.markModified("proposedData");

      revision.status = "submitted";
      revision.submittedBy = getAdminId(req);
      revision.submittedAt = new Date();
      revision.updatedBy = getAdminId(req);

      revision.events.push({
        action: "submitted",
        performedBy: getAdminId(req),
        note:
          "All individual subject correction requests were accepted. " +
          "Correction package submitted for Principal review.",
      });

      await revision.save({ session });
    });

    await createResultAuditLog({
      req,
      action: "SUBMIT_RESULT_CORRECTION",
      description:
        `${req.admin.fullName} submitted subject-teacher correction ` +
        `revision ${revision.revisionNumber} for Principal review.`,
    });

    await createResultActivityLog({
      req,
      action: "SUBMIT_RESULT_CORRECTION",
      studentId: student.studentId,
      details:
        `Submitted subject-teacher correction revision ` +
        `${revision.revisionNumber} for Principal review.`,
    });

    return res.status(200).json({
      success: true,
      message:
        "Subject correction package submitted successfully for Principal review.",
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to submit subject correction package.",
    );
  } finally {
    await session.endSession();
  }
};

/*
|--------------------------------------------------------------------------
| SUBMIT RESULT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /result-corrections/:revisionId/submit
|
|--------------------------------------------------------------------------
*/

exports.submitResultCorrection = asyncHandler(async (req, res) => {
  try {
    const revision = await findResultRevisionById(req.params.revisionId);

    /*
     * Subject-teacher revisions use the dedicated
     * submission validation.
     */
    if (revision.correctionSource === "subject_teacher") {
      return submitSubjectTeacherCorrectionRevision(req, res);
    }

    /*
     * Existing administrator-managed correction workflow.
     */
    if (revision.status !== "draft") {
      return sendError(res, 409, "Only a draft correction can be submitted.");
    }

    const student = await Student.findById(revision.student);

    if (!student) {
      return sendError(res, 404, "Student not found.");
    }

    const academicSession = await AcademicSession.findById(
      revision.academicSession,
    );

    if (!academicSession) {
      return sendError(res, 404, "Academic session not found.");
    }

    const officialResult = await Result.findById(revision.result);

    if (!officialResult || officialResult.status !== "published") {
      return sendError(
        res,
        409,
        "The original published result is no longer available for correction.",
      );
    }

    const originalUpdatedAt = revision.originalSnapshot?.updatedAt
      ? new Date(revision.originalSnapshot.updatedAt).getTime()
      : null;

    const currentUpdatedAt = officialResult.updatedAt
      ? new Date(officialResult.updatedAt).getTime()
      : null;

    if (originalUpdatedAt !== null && originalUpdatedAt !== currentUpdatedAt) {
      return sendError(
        res,
        409,
        "The official result has changed since this correction was opened. Please review the latest result before continuing.",
      );
    }

    try {
      await buildValidatedCorrection(revision, student, academicSession, {
        requireComplete: true,
      });
    } catch (error) {
      return sendError(res, error.statusCode || 400, error.message);
    }

    revision.status = "submitted";
    revision.submittedBy = getAdminId(req);
    revision.submittedAt = new Date();
    revision.updatedBy = getAdminId(req);

    revision.events.push({
      action: "submitted",
      performedBy: getAdminId(req),
      note: "Correction submitted for Principal review.",
    });

    await revision.save();

    await createResultAuditLog({
      req,
      action: "SUBMIT_RESULT_CORRECTION",
      description:
        `${req.admin.fullName} submitted correction revision ` +
        `${revision.revisionNumber} for result ${revision.result}.`,
    });

    await createResultActivityLog({
      req,
      action: "SUBMIT_RESULT_CORRECTION",
      studentId: student.studentId,
      details: `Submitted correction revision ${revision.revisionNumber} for Principal review.`,
    });

    return res.status(200).json({
      success: true,
      message: "Result correction submitted successfully for Principal review.",
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to submit result correction.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| APPROVE RESULT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /result-corrections/:revisionId/approve
|
|--------------------------------------------------------------------------
*/

exports.approveResultCorrection = asyncHandler(async (req, res) => {
  const session = await mongoose.startSession();

  let revision;
  let student;

  try {
    await session.withTransaction(async () => {
      // Reset callback state because MongoDB may retry the transaction.
      revision = undefined;
      student = undefined;
      revision = await ResultRevision.findById(req.params.revisionId).session(
        session,
      );

      if (!revision) {
        throw createControllerError("Result correction not found.", 404);
      }

      if (revision.status !== "submitted" || !revision.isActive) {
        throw createControllerError(
          "Only active submitted corrections can be approved.",
          409,
        );
      }

      const principalComment =
        typeof req.body?.principalComment === "string"
          ? req.body.principalComment.trim()
          : "";

      if (!principalComment) {
        throw createControllerError(
          "Principal comment is required before approving this correction.",
          400,
        );
      }

      student = await Student.findById(revision.student).session(session);

      if (!student) {
        throw createControllerError("Student not found.", 404);
      }

      const academicSession = await AcademicSession.findById(
        revision.academicSession,
      ).session(session);

      if (!academicSession) {
        throw createControllerError("Academic session not found.", 404);
      }

      const officialResult = await Result.findById(revision.result).session(
        session,
      );

      if (!officialResult || officialResult.status !== "published") {
        throw createControllerError(
          "The original published result is no longer available for correction.",
          409,
        );
      }

      // Ensure the correction is based on the current official result.
      const originalUpdatedAt = revision.originalSnapshot?.updatedAt
        ? new Date(revision.originalSnapshot.updatedAt).getTime()
        : null;

      const currentUpdatedAt = officialResult.updatedAt
        ? new Date(officialResult.updatedAt).getTime()
        : null;

      if (
        originalUpdatedAt === null ||
        currentUpdatedAt === null ||
        originalUpdatedAt !== currentUpdatedAt
      ) {
        throw createControllerError(
          "The official result has changed since this correction was initiated. Review the latest result before continuing.",
          409,
        );
      }

      // Additional checks for subject-teacher correction packages.
      if (revision.correctionSource === "subject_teacher") {
        const correctionRequests = await SubjectResultCorrectionRequest.find({
          resultRevision: revision._id,
          isActive: true,
        }).session(session);

        if (correctionRequests.length === 0) {
          throw createControllerError(
            "This subject-teacher correction package has no active subject correction requests.",
            409,
          );
        }

        const unresolvedRequests = correctionRequests.filter(
          (item) => item.status !== "accepted",
        );

        if (unresolvedRequests.length > 0) {
          throw createControllerError(
            "Every subject correction request must be accepted before the Principal can approve this package.",
            409,
          );
        }
      }

      // Validate and persist the complete proposed result.
      const validatedPayload = await buildValidatedCorrection(
        revision,
        student,
        academicSession,
        {
          requireComplete: true,
        },
      );

      revision.proposedData = validatedPayload;
      revision.markModified("proposedData");

      // Third Term requires a fresh Principal decision.
      if (revision.term === "third") {
        const decision = req.body?.principalDecision;

        if (!["promoted", "repeat"].includes(decision)) {
          throw createControllerError(
            "For Third Term, the Principal must choose promoted or repeat.",
            400,
          );
        }

        revision.proposedData = {
          ...revision.proposedData,
          principalDecision: decision,
        };

        revision.markModified("proposedData");
      }

      revision.principalComment = principalComment;
      revision.status = "approved";
      revision.approvedBy = getAdminId(req);
      revision.approvedAt = new Date();
      revision.updatedBy = getAdminId(req);

      revision.events.push({
        action: "approved",
        performedBy: getAdminId(req),
        note: principalComment,
      });

      await revision.save({ session });
    });

    await createResultAuditLog({
      req,
      action: "APPROVE_RESULT_CORRECTION",
      description:
        `${req.admin.fullName} approved correction revision ` +
        `${revision.revisionNumber} for result ${revision.result}.`,
    });

    await createResultActivityLog({
      req,
      action: "APPROVE_RESULT_CORRECTION",
      studentId: student.studentId,
      details: `Approved correction revision ${revision.revisionNumber}.`,
    });

    return res.status(200).json({
      success: true,
      message:
        "Result correction approved successfully. It is awaiting publication.",
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to approve result correction.",
    );
  } finally {
    await session.endSession();
  }
});

/*
|--------------------------------------------------------------------------
| REJECT RESULT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /result-corrections/:revisionId/reject
|
|--------------------------------------------------------------------------
*/

exports.rejectResultCorrection = asyncHandler(async (req, res) => {
  const session = await mongoose.startSession();

  try {
    const revision = await findResultRevisionById(req.params.revisionId);

    if (revision.status !== "submitted") {
      return sendError(res, 409, "Only submitted corrections can be rejected.");
    }

    const rejectionReason =
      typeof req.body?.rejectionReason === "string"
        ? req.body.rejectionReason.trim()
        : "";

    if (!rejectionReason) {
      return sendError(res, 400, "A rejection reason is required.");
    }

    if (rejectionReason.length > 2000) {
      return sendError(
        res,
        400,
        "The rejection reason cannot exceed 2000 characters.",
      );
    }

    const adminId = getAdminId(req);

    if (!adminId) {
      return sendError(res, 401, "Administrator authentication is required.");
    }

    let rejectedRevision;
    let returnedRequestCount = 0;

    await session.withTransaction(async () => {
      // Reset callback state because MongoDB may retry the transaction.
      rejectedRevision = undefined;
      returnedRequestCount = 0;
      const currentRevision = await ResultRevision.findById(
        revision._id,
      ).session(session);

      if (
        !currentRevision ||
        currentRevision.status !== "submitted" ||
        !currentRevision.isActive
      ) {
        throw createControllerError(
          "This correction is no longer awaiting Principal review.",
          409,
        );
      }
      if (currentRevision.correctionSource === "subject_teacher") {
        const correctionRequests = await SubjectResultCorrectionRequest.find({
          resultRevision: currentRevision._id,
          isActive: true,
        }).session(session);

        if (correctionRequests.length === 0) {
          throw createControllerError(
            "The subject-teacher correction package has no active requests.",
            409,
          );
        }

        const unresolvedRequests = correctionRequests.filter(
          (item) => item.status !== "accepted",
        );

        if (unresolvedRequests.length > 0) {
          throw createControllerError(
            "The correction package contains unresolved subject requests.",
            409,
          );
        }

        for (const correctionRequest of correctionRequests) {
          correctionRequest.status = "returned";
          correctionRequest.adminReviewNote = rejectionReason;
          correctionRequest.reviewedBy = adminId;
          correctionRequest.reviewedAt = new Date();

          correctionRequest.events.push({
            action: "returned",
            actorType: "admin",
            performedByAdmin: adminId,
            note: rejectionReason,
            performedAt: new Date(),
          });

          await correctionRequest.save({ session });
        }

        returnedRequestCount = correctionRequests.length;
      }

      currentRevision.status = "rejected";
      currentRevision.rejectionReason = rejectionReason;
      currentRevision.rejectedBy = adminId;
      currentRevision.rejectedAt = new Date();
      currentRevision.updatedBy = adminId;

      currentRevision.events.push({
        action: "rejected",
        performedBy: adminId,
        note: rejectionReason,
      });

      await currentRevision.save({ session });

      rejectedRevision = currentRevision;
    });

    await createResultAuditLog({
      req,
      action: "REJECT_RESULT_CORRECTION",
      description:
        `${req.admin.fullName} rejected correction revision ` +
        `${rejectedRevision.revisionNumber}. Reason: ${rejectionReason}. ` +
        `Subject requests returned: ${returnedRequestCount}.`,
    });

    return res.status(200).json({
      success: true,
      message:
        rejectedRevision.correctionSource === "subject_teacher"
          ? "Correction package rejected. All accepted subject requests have been returned to their original teachers."
          : "Result correction rejected. It can be edited and resubmitted.",
      revision: rejectedRevision,
      returnedRequestCount,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to reject result correction.",
    );
  } finally {
    await session.endSession();
  }
});

/*
|--------------------------------------------------------------------------
| PUBLISH RESULT CORRECTION
|--------------------------------------------------------------------------
|
| PATCH /result-corrections/:revisionId/publish
|
| This is the ONLY operation that replaces the official published
| result with the proposed correction.
|
|--------------------------------------------------------------------------
*/

exports.publishResultCorrection = asyncHandler(async (req, res) => {
  const session = await mongoose.startSession();

  let revision;
  let officialResult;
  let student;

  try {
    await session.withTransaction(async () => {
      // Reset callback state because MongoDB may retry the transaction.
      revision = undefined;
      officialResult = undefined;
      student = undefined;
      revision = await ResultRevision.findById(req.params.revisionId).session(
        session,
      );

      if (!revision) {
        throw createControllerError("Result correction not found.", 404);
      }

      if (revision.status !== "approved") {
        throw createControllerError(
          "Only approved corrections can be published.",
          409,
        );
      }

      if (req.body?.confirm !== true) {
        throw createControllerError(
          "Publishing the correction must be explicitly confirmed.",
          400,
        );
      }

      if (!revision.principalComment?.trim()) {
        throw createControllerError(
          "A Principal comment is required before publishing the correction.",
          400,
        );
      }

      if (
        revision.term === "third" &&
        !["promoted", "repeat"].includes(
          revision.proposedData?.principalDecision,
        )
      ) {
        throw createControllerError(
          "A final Principal decision of promoted or repeat is required before publishing this Third Term correction.",
          400,
        );
      }

      officialResult = await Result.findById(revision.result).session(session);

      if (!officialResult) {
        throw createControllerError(
          "The original result could not be found.",
          404,
        );
      }

      if (officialResult.status !== "published") {
        throw createControllerError(
          "The original result is no longer published. The correction cannot be applied.",
          409,
        );
      }

      // Reject a correction based on an outdated official result.
      const originalUpdatedAt = revision.originalSnapshot?.updatedAt
        ? new Date(revision.originalSnapshot.updatedAt).getTime()
        : null;

      const currentUpdatedAt = officialResult.updatedAt
        ? new Date(officialResult.updatedAt).getTime()
        : null;

      if (
        originalUpdatedAt === null ||
        currentUpdatedAt === null ||
        originalUpdatedAt !== currentUpdatedAt
      ) {
        throw createControllerError(
          "The official result has changed since this correction was initiated. Review the latest result before continuing.",
          409,
        );
      }

      if (
        !revision.isActive ||
        !["admin", "subject_teacher"].includes(revision.correctionSource)
      ) {
        throw createControllerError(
          "This correction revision is not eligible for publication.",
          409,
        );
      }

      if (revision.correctionSource === "subject_teacher") {
        const correctionRequests = await SubjectResultCorrectionRequest.find({
          resultRevision: revision._id,
          isActive: true,
        }).session(session);

        if (correctionRequests.length === 0) {
          throw createControllerError(
            "This subject-teacher correction package has no active subject correction requests.",
            409,
          );
        }

        const unresolvedRequests = correctionRequests.filter(
          (item) => item.status !== "accepted",
        );

        if (unresolvedRequests.length > 0) {
          throw createControllerError(
            "Every subject correction request must remain accepted before publication.",
            409,
          );
        }
      }

      student = await Student.findById(revision.student).session(session);

      if (!student) {
        throw createControllerError("Student not found.", 404);
      }

      const academicSession = await AcademicSession.findById(
        revision.academicSession,
      ).session(session);

      if (!academicSession) {
        throw createControllerError("Academic session not found.", 404);
      }

      // Revalidate the complete correction at publication time.
      // This also rebuilds Third Term calculations.
      const payload = await buildValidatedCorrection(
        revision,
        student,
        academicSession,
        { requireComplete: true },
      );

      if (
        revision.term === "third" &&
        !["promoted", "repeat"].includes(
          revision.proposedData?.principalDecision,
        )
      ) {
        throw createControllerError(
          "A valid Principal promotion decision is required.",
          400,
        );
      }

      // Update only the assessment data on the official result.
      officialResult.subjectResults = payload.subjectResults;
      officialResult.attendance = payload.attendance;
      officialResult.affectiveDomain = payload.affectiveDomain;
      officialResult.psychomotorDomain = payload.psychomotorDomain;
      officialResult.conduct = payload.conduct;
      officialResult.specialReport = payload.specialReport;
      officialResult.sports = payload.sports;
      officialResult.clubs = payload.clubs;

      officialResult.comments = {
        classTeacher: payload.comments?.classTeacher || "",
        principal: revision.principalComment,
        performance: payload.performanceComment || "",
      };

      officialResult.termDates = payload.termDates;
      officialResult.totalScore = payload.totalScore;
      officialResult.totalObtainableMarks = payload.totalObtainableMarks;
      officialResult.overallPercentage = payload.overallPercentage;
      officialResult.performanceComment = payload.performanceComment;
      officialResult.promotionStatus = payload.promotionStatus;

      officialResult.principalDecision =
        revision.term === "third"
          ? revision.proposedData.principalDecision
          : "pending";

      // Keep the official result published.
      officialResult.status = "published";
      officialResult.publishedBy = getAdminId(req);
      officialResult.publishedAt = new Date();
      officialResult.updatedBy = getAdminId(req);

      // Both saves belong to the SAME transaction.
      await officialResult.save({ session });

      revision.status = "published";
      revision.isActive = false;
      revision.publishedBy = getAdminId(req);
      revision.publishedAt = new Date();
      revision.updatedBy = getAdminId(req);

      revision.events.push({
        action: "published",
        performedBy: getAdminId(req),
        note: "Approved correction published. Official result updated.",
      });

      await revision.save({ session });
    });

    // Only write audit/activity logs after the transaction commits.
    await createResultAuditLog({
      req,
      action: "PUBLISH_RESULT_CORRECTION",
      description:
        `${req.admin.fullName} published correction revision ` +
        `${revision.revisionNumber} for the ${revision.term} term ` +
        `result of student ${student.studentId}.`,
    });

    await createResultActivityLog({
      req,
      action: "PUBLISH_RESULT_CORRECTION",
      studentId: student.studentId,
      details:
        `Published correction revision ${revision.revisionNumber}. ` +
        "The student's official published result has been updated.",
    });

    return res.status(200).json({
      success: true,
      message:
        "Corrected result published successfully. The student can now see the updated result.",
      result: officialResult,
      revision,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to publish result correction.",
    );
  } finally {
    await session.endSession();
  }
});

exports.getMyPublishedResults = asyncHandler(async (req, res) => {
  try {
    const studentAuthId = getStudentAuthId(req);

    if (!studentAuthId) {
      return sendError(res, 401, "Student authentication is required.");
    }

    if (!isValidObjectId(studentAuthId)) {
      return sendError(res, 401, "Invalid authenticated student identity.");
    }

    const results = await Result.find({
      student: studentAuthId,
      status: "published",
    })
      .populate({
        path: "academicSession",
        select: "name terms",
      })
      .populate({
        path: "student",
        select:
          "studentId firstName lastName otherName currentClass session photo",
      })
      .sort({
        academicSession: -1,
        term: 1,
      })
      .lean();

    // Return early if the student has no published results.
    if (results.length === 0) {
      return res.status(200).json({
        success: true,
        results: [],
      });
    }

    // Find promotion records linked to these specific results.
    const resultIds = results.map((item) => item._id);

    const promotions = await Promotion.find({
      sourceResult: { $in: resultIds },
    })
      .select("sourceResult decision fromClass toClass appliedAt")
      .lean();

    // Match each applied promotion to its source result.
    const promotionMap = new Map(
      promotions.map((promotion) => [
        promotion.sourceResult.toString(),
        promotion,
      ]),
    );

    const resultsWithPromotion = results.map((item) => ({
      ...item,
      promotion: promotionMap.get(item._id.toString()) || null,
    }));

    return res.status(200).json({
      success: true,
      results: resultsWithPromotion,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch published results.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET MY PUBLISHED RESULT
|--------------------------------------------------------------------------
|
| GET /results/my/:resultId
|
| Student can only access a result belonging
| to the authenticated student.
|
|--------------------------------------------------------------------------
*/

exports.getMyPublishedResult = asyncHandler(async (req, res) => {
  try {
    const studentAuthId = getStudentAuthId(req);

    if (!studentAuthId) {
      return sendError(res, 401, "Student authentication is required.");
    }

    if (!isValidObjectId(studentAuthId)) {
      return sendError(res, 401, "Invalid authenticated student identity.");
    }

    const resultId = req.params.id;

    if (!isValidObjectId(resultId)) {
      return sendError(res, 400, "Invalid result ID.");
    }

    /*
     * Ownership is enforced directly in the
     * database query.
     *
     * This is safer than:
     *
     * 1. finding any result
     * 2. checking student ID afterward.
     *
     * The authenticated student must match
     * the result owner.
     */
    const result = await Result.findOne({
      _id: resultId,

      student: studentAuthId,

      status: "published",
    })
      .populate({
        path: "student",
        select:
          "studentId firstName lastName otherName gender dateOfBirth currentClass session photo",
      })

      .populate({
        path: "academicSession",
        select: "name terms",
      })

      .populate({
        path: "subjectResults.subject",
        select: "name code",
      })

      .lean();

    /*
     * Return 404 rather than revealing whether
     * another student's result exists.
     */
    if (!result) {
      return sendError(res, 404, "Published result not found.");
    }
    const promotion = await Promotion.findOne({
      sourceResult: result._id,
    })
      .select("decision fromClass toClass appliedAt")
      .lean();

    return res.status(200).json({
      success: true,
      result: {
        ...result,
        promotion: promotion || null,
      },
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch published result.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET STUDENT RESULT HISTORY
|--------------------------------------------------------------------------
|
| GET /results/student/:studentId/history
|
| ADMIN endpoint.
|
| This endpoint is different from the student
| endpoint above because administrators are
| allowed to inspect a student's history when
| their route permission allows it.
|
|--------------------------------------------------------------------------
*/

exports.getStudentResultHistory = asyncHandler(async (req, res) => {
  try {
    const student = await resolveStudent(req.params.studentId);

    const results = await Result.find({
      student: student._id,
    })
      .populate({
        path: "academicSession",
        select: "name terms",
      })

      .sort({
        createdAt: -1,
      })

      .lean();

    return res.status(200).json({
      success: true,

      student: {
        _id: student._id,

        studentId: student.studentId,

        firstName: student.firstName,

        lastName: student.lastName,

        otherName: student.otherName,

        currentClass: student.currentClass,

        session: student.session,
      },

      results,
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to fetch student result history.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| GET RESULT STATISTICS
|--------------------------------------------------------------------------
|
| GET /results/statistics
|
| Admin endpoint for result analytics.
|
| By default, statistics are calculated from
| approved and published results only.
|
|--------------------------------------------------------------------------
*/

exports.getResultStatistics = asyncHandler(async (req, res) => {
  try {
    const { academicSessionId, term, currentClass, status } = req.query;

    const filter = {};

    /*
     * Only approved/published results should
     * normally contribute to academic statistics.
     *
     * This prevents incomplete drafts from
     * affecting school analytics.
     */
    if (status) {
      if (!VALID_STATUSES.includes(status)) {
        return sendError(res, 400, "Invalid result status.");
      }

      filter.status = status;
    } else {
      filter.status = {
        $in: ["approved", "published"],
      };
    }

    /*
     * Academic session filter.
     */
    if (academicSessionId) {
      if (!isValidObjectId(academicSessionId)) {
        return sendError(res, 400, "Invalid academic session ID.");
      }

      filter.academicSession = new mongoose.Types.ObjectId(academicSessionId);
    }

    /*
     * Term filter.
     */
    if (term) {
      if (!VALID_TERMS.includes(term)) {
        return sendError(res, 400, "Invalid term.");
      }

      filter.term = term;
    }

    /*
     * Class filter.
     */
    if (currentClass) {
      filter.currentClass = currentClass.trim();
    }

    /*
     * Aggregate result statistics.
     */
    const [summary, byTerm, byClass, promotionSummary] = await Promise.all([
      Result.aggregate([
        {
          $match: filter,
        },

        {
          $group: {
            _id: null,

            totalResults: {
              $sum: 1,
            },

            averagePercentage: {
              $avg: "$overallPercentage",
            },

            highestPercentage: {
              $max: "$overallPercentage",
            },

            lowestPercentage: {
              $min: "$overallPercentage",
            },

            totalScore: {
              $sum: "$totalScore",
            },

            totalObtainableMarks: {
              $sum: "$totalObtainableMarks",
            },
          },
        },

        {
          $project: {
            _id: 0,

            totalResults: 1,

            averagePercentage: {
              $round: ["$averagePercentage", 2],
            },

            highestPercentage: {
              $round: ["$highestPercentage", 2],
            },

            lowestPercentage: {
              $round: ["$lowestPercentage", 2],
            },

            totalScore: 1,

            totalObtainableMarks: 1,
          },
        },
      ]),

      Result.aggregate([
        {
          $match: filter,
        },

        {
          $group: {
            _id: "$term",

            totalResults: {
              $sum: 1,
            },

            averagePercentage: {
              $avg: "$overallPercentage",
            },

            highestPercentage: {
              $max: "$overallPercentage",
            },

            lowestPercentage: {
              $min: "$overallPercentage",
            },
          },
        },

        {
          $project: {
            _id: 0,

            term: "$_id",

            totalResults: 1,

            averagePercentage: {
              $round: ["$averagePercentage", 2],
            },

            highestPercentage: {
              $round: ["$highestPercentage", 2],
            },

            lowestPercentage: {
              $round: ["$lowestPercentage", 2],
            },
          },
        },

        {
          $sort: {
            term: 1,
          },
        },
      ]),

      Result.aggregate([
        {
          $match: filter,
        },

        {
          $group: {
            _id: "$currentClass",

            totalResults: {
              $sum: 1,
            },

            averagePercentage: {
              $avg: "$overallPercentage",
            },

            highestPercentage: {
              $max: "$overallPercentage",
            },

            lowestPercentage: {
              $min: "$overallPercentage",
            },
          },
        },

        {
          $project: {
            _id: 0,

            currentClass: "$_id",

            totalResults: 1,

            averagePercentage: {
              $round: ["$averagePercentage", 2],
            },

            highestPercentage: {
              $round: ["$highestPercentage", 2],
            },

            lowestPercentage: {
              $round: ["$lowestPercentage", 2],
            },
          },
        },

        {
          $sort: {
            currentClass: 1,
          },
        },
      ]),

      Result.aggregate([
        {
          $match: {
            ...filter,

            term: "third",
          },
        },

        {
          $group: {
            _id: "$principalDecision",

            count: {
              $sum: 1,
            },
          },
        },

        {
          $project: {
            _id: 0,

            decision: "$_id",

            count: 1,
          },
        },

        {
          $sort: {
            decision: 1,
          },
        },
      ]),
    ]);

    /*
     * If no results exist, return a predictable
     * empty statistics structure.
     */
    const statistics = summary[0] || {
      totalResults: 0,

      averagePercentage: 0,

      highestPercentage: 0,

      lowestPercentage: 0,

      totalScore: 0,

      totalObtainableMarks: 0,
    };

    return res.status(200).json({
      success: true,

      statistics: {
        summary: statistics,

        byTerm,

        byClass,

        thirdTermPromotion: promotionSummary,
      },
    });
  } catch (error) {
    return sendError(
      res,
      error.statusCode || 500,
      error.message || "Unable to calculate result statistics.",
    );
  }
});

/*
|--------------------------------------------------------------------------
| MODULE EXPORTS
|--------------------------------------------------------------------------
|
| All controller functions are exported above
| through exports.<functionName>.
|
| No additional module.exports assignment is
| required here.
|
|--------------------------------------------------------------------------
*/
