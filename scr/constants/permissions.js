const PERMISSIONS = Object.freeze([
  // Students
  "students.view",
  "students.create",
  "students.update",
  "students.delete",
  "students.export",
  "students.photo",
  "students.import",
  "students.restore",

  // Results
  "results.create",
  "results.view",
  "results.update",
  "results.submit",
  "results.approve",
  "results.publish",
  "results.documents.manage",

  // Promotions
  "promotion.view",
  "promotion.apply",

  // Academic sessions
  "academic-sessions.view",
  "academic-sessions.create",
  "academic-sessions.update",

  // Subjects
  "subjects.view",

  // Class subject allocations
  "class-subject-allocations.view",
  "class-subject-allocations.create",
  "class-subject-allocations.update",

  // Departments
  "departments.view",

  // Teacher assignments
  "teacher-assignments.view",
  "teacher-assignments.create",
  "teacher-assignments.update",

  // Teachers
  "teachers.view",
  "teachers.create",
  "teachers.update",
  "teachers.password-reset",

  // Admins
  "admins.manage",
  "admins.create",
  "admins.update",
  "admins.delete",
]);

const PERMISSION_SET = new Set(PERMISSIONS);

const ADMIN_PRIVILEGED_PERMISSIONS = Object.freeze([
  "admins.manage",
  "admins.create",
  "admins.update",
  "admins.delete",
]);

const ADMIN_PRIVILEGED_PERMISSION_SET = new Set(ADMIN_PRIVILEGED_PERMISSIONS);

module.exports = {
  PERMISSIONS,
  PERMISSION_SET,
  ADMIN_PRIVILEGED_PERMISSIONS,
  ADMIN_PRIVILEGED_PERMISSION_SET,
};
