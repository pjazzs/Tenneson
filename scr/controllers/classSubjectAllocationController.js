const mongoose = require("mongoose");
const asyncHandler = require("express-async-handler");

const ClassSubjectAllocation = require("../models/ClassSubjectAllocation");
const SchoolClass = require("../models/SchoolClass");
const Department = require("../models/Department");
const Subject = require("../models/Subject");

const createAuditLog = require("../utils/createAuditLog");

/*
|--------------------------------------------------------------------------
| HELPERS
|--------------------------------------------------------------------------
*/

const validateObjectId = (id) => mongoose.isValidObjectId(id);

const isPlainObject = (value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
};

const sendInvalidId = (res, field) =>
  res.status(400).json({
    success: false,
    message: `Invalid ${field} ID.`,
  });

const sendInvalidBody = (res) =>
  res.status(400).json({
    success: false,
    message: "Request body must be a valid object.",
  });

const handleDuplicateError = (error, res) => {
  if (error.code !== 11000) return false;

  res.status(409).json({
    success: false,
    message:
      "This subject has already been allocated to this class and department.",
  });

  return true;
};

const parsePositiveInteger = (value, field, defaultValue, maximum) => {
  if (value === undefined) {
    return { value: defaultValue };
  }

  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return {
      error: `${field} must be a positive integer.`,
    };
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed)) {
    return {
      error: `${field} must be a valid positive integer.`,
    };
  }

  return {
    value: maximum ? Math.min(parsed, maximum) : parsed,
  };
};
/*
|--------------------------------------------------------------------------
| ALLOCATION OPTIONS
|--------------------------------------------------------------------------
*/

exports.getAllocationOptions = asyncHandler(async (req, res) => {
  const [classes, departments, subjects] = await Promise.all([
    SchoolClass.find({ isActive: true })
      .select("_id name level hasDepartments")
      .sort({ name: 1 })
      .lean(),

    Department.find({ isActive: true })
      .select("_id name code")
      .sort({ name: 1 })
      .lean(),

    Subject.find({ isActive: true })
      .select("_id name code")
      .sort({ name: 1 })
      .lean(),
  ]);

  return res.status(200).json({
    success: true,
    options: {
      classes,
      departments,
      subjects,
    },
  });
});

/*
|--------------------------------------------------------------------------
| GET CLASS-SUBJECT ALLOCATIONS
|--------------------------------------------------------------------------
*/

exports.getClassSubjectAllocations = asyncHandler(async (req, res) => {
  const pageResult = parsePositiveInteger(req.query.page, "Page", 1);
  const limitResult = parsePositiveInteger(req.query.limit, "Limit", 20, 100);

  if (pageResult.error) {
    return res.status(400).json({
      success: false,
      message: pageResult.error,
    });
  }

  if (limitResult.error) {
    return res.status(400).json({
      success: false,
      message: limitResult.error,
    });
  }

  const page = pageResult.value;
  const limit = limitResult.value;

  const status = req.query.status === undefined ? "active" : req.query.status;

  if (
    typeof status !== "string" ||
    !["active", "inactive", "all"].includes(status)
  ) {
    return res.status(400).json({
      success: false,
      message: "Status must be active, inactive, or all.",
    });
  }

  const filter = {};

  if (status === "active") {
    filter.isActive = true;
  } else if (status === "inactive") {
    filter.isActive = false;
  }

  const filters = [
    ["classId", "schoolClass"],
    ["subjectId", "subject"],
  ];

  for (const [queryField, databaseField] of filters) {
    const value = req.query[queryField];

    if (value !== undefined) {
      if (typeof value !== "string" || !validateObjectId(value)) {
        return sendInvalidId(res, queryField);
      }

      filter[databaseField] = value;
    }
  }

  if (req.query.departmentId !== undefined) {
    const departmentId = req.query.departmentId;

    if (departmentId === "none") {
      filter.department = null;
    } else {
      if (typeof departmentId !== "string" || !validateObjectId(departmentId)) {
        return sendInvalidId(res, "department");
      }

      filter.department = departmentId;
    }
  }

  const skip = (page - 1) * limit;

  if (!Number.isSafeInteger(skip)) {
    return res.status(400).json({
      success: false,
      message: "Page value is too large.",
    });
  }

  const [allocations, totalAllocations] = await Promise.all([
    ClassSubjectAllocation.find(filter)
      .populate("schoolClass", "name level hasDepartments")
      .populate("department", "name code")
      .populate("subject", "name code")
      .populate("createdBy", "fullName")
      .populate("updatedBy", "fullName")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),

    ClassSubjectAllocation.countDocuments(filter),
  ]);

  return res.status(200).json({
    success: true,
    allocations,
    pagination: {
      currentPage: page,
      limit,
      totalAllocations,
      totalPages: Math.ceil(totalAllocations / limit),
    },
  });
});

/*
|--------------------------------------------------------------------------
| CREATE CLASS-SUBJECT ALLOCATION
|--------------------------------------------------------------------------
*/

exports.createClassSubjectAllocation = asyncHandler(async (req, res) => {
  if (!isPlainObject(req.body)) {
    return sendInvalidBody(res);
  }

  const { schoolClass, department, subject } = req.body;

  if (
    typeof schoolClass !== "string" ||
    !schoolClass.trim() ||
    typeof subject !== "string" ||
    !subject.trim()
  ) {
    return res.status(400).json({
      success: false,
      message: "Class and subject are required.",
    });
  }

  if (!validateObjectId(schoolClass)) {
    return sendInvalidId(res, "class");
  }

  if (!validateObjectId(subject)) {
    return sendInvalidId(res, "subject");
  }

  if (
    department !== undefined &&
    department !== null &&
    department !== "" &&
    (typeof department !== "string" || !validateObjectId(department))
  ) {
    return sendInvalidId(res, "department");
  }

  const [selectedClass, selectedSubject] = await Promise.all([
    SchoolClass.findById(schoolClass),
    Subject.findById(subject),
  ]);

  if (!selectedClass || !selectedClass.isActive) {
    return res.status(404).json({
      success: false,
      message: "Selected class does not exist or is inactive.",
    });
  }

  if (!selectedSubject || !selectedSubject.isActive) {
    return res.status(404).json({
      success: false,
      message: "Selected subject does not exist or is inactive.",
    });
  }

  let selectedDepartment = null;

  if (department) {
    selectedDepartment = await Department.findById(department);

    if (!selectedDepartment || !selectedDepartment.isActive) {
      return res.status(404).json({
        success: false,
        message: "Selected department does not exist or is inactive.",
      });
    }
  }

  if (selectedClass.hasDepartments && !selectedDepartment) {
    return res.status(400).json({
      success: false,
      message: "A department is required for senior classes.",
    });
  }

  if (!selectedClass.hasDepartments && selectedDepartment) {
    return res.status(400).json({
      success: false,
      message: "Junior classes cannot have a department.",
    });
  }

  let allocation;

  try {
    allocation = await ClassSubjectAllocation.create({
      schoolClass: selectedClass._id,
      department: selectedDepartment?._id || null,
      subject: selectedSubject._id,
      isActive: true,
      createdBy: req.admin._id,
      updatedBy: req.admin._id,
    });
  } catch (error) {
    if (handleDuplicateError(error, res)) return;

    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    }

    throw error;
  }

  await createAuditLog({
    user: req.admin._id,
    action: "CREATE",
    module: "CLASS_SUBJECT_ALLOCATION",
    description: `${req.admin.fullName} allocated ${selectedSubject.name} to ${selectedClass.name}${selectedDepartment ? ` (${selectedDepartment.name})` : ""}.`,
    req,
  });

  const populatedAllocation = await ClassSubjectAllocation.findById(
    allocation._id,
  )
    .populate("schoolClass", "name level hasDepartments")
    .populate("department", "name code")
    .populate("subject", "name code")
    .lean();

  return res.status(201).json({
    success: true,
    message: "Subject allocated to class successfully.",
    allocation: populatedAllocation,
  });
});

/*
|--------------------------------------------------------------------------
| ACTIVATE / DEACTIVATE ALLOCATION
|--------------------------------------------------------------------------
|
| Deactivation does not delete the allocation or associated teacher
| assignments.
|
*/

exports.updateClassSubjectAllocationStatus = asyncHandler(async (req, res) => {
  if (!isPlainObject(req.body)) {
    return sendInvalidBody(res);
  }

  const { id } = req.params;
  const { isActive } = req.body;

  if (!validateObjectId(id)) {
    return sendInvalidId(res, "allocation");
  }

  if (typeof isActive !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "isActive must be either true or false.",
    });
  }

  const allocation = await ClassSubjectAllocation.findById(id)
    .populate("schoolClass", "name isActive")
    .populate("department", "name isActive")
    .populate("subject", "name isActive");

  if (!allocation) {
    return res.status(404).json({
      success: false,
      message: "Subject allocation not found.",
    });
  }

  if (isActive) {
    if (
      !allocation.schoolClass?.isActive ||
      !allocation.subject?.isActive ||
      (allocation.department && !allocation.department.isActive)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Cannot activate this allocation while its class, subject, or department is inactive or unavailable.",
      });
    }
  }

  if (allocation.isActive === isActive) {
    return res.status(200).json({
      success: true,
      message: `Subject allocation is already ${isActive ? "active" : "inactive"}.`,
      allocation,
    });
  }

  allocation.isActive = isActive;
  allocation.updatedBy = req.admin._id;

  await allocation.save();

  const subjectName = allocation.subject?.name || "the subject";
  const className = allocation.schoolClass?.name || "the class";

  await createAuditLog({
    user: req.admin._id,
    action: isActive ? "ACTIVATE" : "DEACTIVATE",
    module: "CLASS_SUBJECT_ALLOCATION",
    description: `${req.admin.fullName} ${isActive ? "activated" : "deactivated"} the ${subjectName} allocation for ${className}.`,
    req,
  });

  return res.status(200).json({
    success: true,
    message: `Subject allocation ${isActive ? "activated" : "deactivated"} successfully.`,
    allocation,
  });
});
