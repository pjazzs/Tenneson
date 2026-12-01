const request = require("supertest");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const app = require("../app");
const Admin = require("../models/Admin");
const StudentCredential = require("../models/StudentCredential");

describe("Student Archive API", () => {
  let token;
  let studentId;
  let studentMongoId;

  beforeEach(async () => {
    const hashedPassword = await bcrypt.hash("password123", 12);

    const adminEmail = `admin${Date.now()}@test.com`;

    await Admin.create({
      fullName: "Test Admin",
      email: adminEmail,
      password: hashedPassword,
      role: "admin",
      permissions: [
        "students.create",
        "students.view",
        "students.delete",
        "students.restore",
      ],
    });

    const loginResponse = await request(app).post("/api/v1/auth/login").send({
      email: adminEmail,
      password: "password123",
    });

    token = loginResponse.body.token;

    const studentResponse = await request(app)
      .post("/api/v1/students")
      .set("Authorization", `Bearer ${token}`)
      .send({
        firstName: "John",
        lastName: "Doe",
        gender: "Male",
        dateOfBirth: "2012-05-10",
        admissionYear: 2025,
        currentClass: "JSS1",
        session: "2025/2026",
        parentPhone: "08012345678",
      });

    expect(studentResponse.statusCode).toBe(201);

    studentId = studentResponse.body.student.studentId;
    studentMongoId = studentResponse.body.student._id;

    expect(studentId).toBeDefined();
    expect(studentMongoId).toBeDefined();
  });

  test("Should archive a student successfully", async () => {
    const response = await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.message).toBe("Student archived successfully");
  });

  test("Should return archived students", async () => {
    await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    const response = await request(app)
      .get("/api/v1/students/archived")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.totalStudents).toBeGreaterThan(0);
    expect(Array.isArray(response.body.students)).toBe(true);

    expect(response.body.page).toBe(1);
    expect(response.body.limit).toBe(20);
    expect(response.body.totalPages).toBe(1);

    const archivedStudent = response.body.students.find(
      (student) => student.studentId === studentId,
    );

    expect(archivedStudent).toBeDefined();
    expect(archivedStudent.isActive).toBe(false);
  });

  test("Should not include archived student in active students", async () => {
    await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    const response = await request(app)
      .get("/api/v1/students")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);

    const archivedStudent = response.body.students.find(
      (student) => student.studentId === studentId,
    );

    expect(archivedStudent).toBeUndefined();
  });

  test("Should restore an archived student successfully", async () => {
    await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    const response = await request(app)
      .patch(`/api/v1/students/${studentMongoId}/restore`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.message).toBe("Student restored successfully");
  });

  test("Should return 404 when restoring non-existing student", async () => {
    const nonExistingStudentId = new mongoose.Types.ObjectId().toString();

    const response = await request(app)
      .patch(`/api/v1/students/${nonExistingStudentId}/restore`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(404);
    expect(response.body.success).toBe(false);
  });

  test("Should deactivate student credential when archiving a student", async () => {
    const credentialBeforeArchive = await StudentCredential.findOne({
      username: studentId,
    });

    expect(credentialBeforeArchive).not.toBeNull();
    expect(credentialBeforeArchive.isActive).toBe(true);

    const response = await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);

    const credentialAfterArchive = await StudentCredential.findOne({
      username: studentId,
    });

    expect(credentialAfterArchive).not.toBeNull();
    expect(credentialAfterArchive.isActive).toBe(false);
  });

  test("Should invalidate existing student tokens after archive and restore", async () => {
    const credentialBefore = await StudentCredential.findOne({
      username: studentId,
    });

    expect(credentialBefore).not.toBeNull();

    const originalTokenVersion = credentialBefore.tokenVersion;

    const oldToken = jwt.sign(
      {
        id: credentialBefore._id.toString(),
        type: "student",
        tokenVersion: originalTokenVersion,
      },
      process.env.JWT_SECRET,
      { expiresIn: "15m" },
    );

    const archiveResponse = await request(app)
      .delete(`/api/v1/students/${studentMongoId}`)
      .set("Authorization", `Bearer ${token}`);

    expect(archiveResponse.statusCode).toBe(200);

    const restoreResponse = await request(app)
      .patch(`/api/v1/students/${studentMongoId}/restore`)
      .set("Authorization", `Bearer ${token}`);

    expect(restoreResponse.statusCode).toBe(200);

    const credentialAfter = await StudentCredential.findOne({
      username: studentId,
    });

    expect(credentialAfter.isActive).toBe(true);
    expect(credentialAfter.tokenVersion).toBe(originalTokenVersion + 2);

    const oldTokenResponse = await request(app)
      .get("/api/v1/student/me")
      .set("Authorization", `Bearer ${oldToken}`);

    expect(oldTokenResponse.statusCode).toBe(401);
  });
  test("Should paginate archived students", async () => {
    const studentsToCreate = 25;

    for (let i = 1; i <= studentsToCreate; i++) {
      const response = await request(app)
        .post("/api/v1/students")
        .set("Authorization", `Bearer ${token}`)
        .send({
          firstName: `Student${i}`,
          lastName: "Archived",
          gender: i % 2 === 0 ? "Female" : "Male",
          dateOfBirth: `2012-05-${String((i % 28) + 1).padStart(2, "0")}`,
          admissionYear: 2025,
          currentClass: "JSS1",
          session: "2025/2026",
          parentPhone: "08012345678",
        });

      expect(response.statusCode).toBe(201);

      const createdStudentMongoId = response.body.student._id;

      expect(createdStudentMongoId).toBeDefined();

      await request(app)
        .delete(`/api/v1/students/${createdStudentMongoId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
    }

    const response = await request(app)
      .get("/api/v1/students/archived?page=2&limit=10")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);

    expect(response.body.totalStudents).toBe(25);

    expect(response.body.page).toBe(2);
    expect(response.body.limit).toBe(10);
    expect(response.body.totalPages).toBe(3);

    expect(Array.isArray(response.body.students)).toBe(true);
    expect(response.body.students).toHaveLength(10);

    response.body.students.forEach((student) => {
      expect(student.isActive).toBe(false);
    });
  });

  test("Should return the correct final page of archived students", async () => {
    const studentsToCreate = 25;

    for (let i = 1; i <= studentsToCreate; i++) {
      const response = await request(app)
        .post("/api/v1/students")
        .set("Authorization", `Bearer ${token}`)
        .send({
          firstName: `Student${i}`,
          lastName: "Archived",
          gender: i % 2 === 0 ? "Female" : "Male",
          dateOfBirth: `2012-06-${String((i % 28) + 1).padStart(2, "0")}`,
          admissionYear: 2025,
          currentClass: "JSS1",
          session: "2025/2026",
          parentPhone: "08012345678",
        });

      expect(response.statusCode).toBe(201);

      const createdStudentMongoId = response.body.student._id;

      expect(createdStudentMongoId).toBeDefined();

      await request(app)
        .delete(`/api/v1/students/${createdStudentMongoId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
    }

    const response = await request(app)
      .get("/api/v1/students/archived?page=3&limit=10")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);

    expect(response.body.totalStudents).toBe(25);

    expect(response.body.page).toBe(3);
    expect(response.body.limit).toBe(10);
    expect(response.body.totalPages).toBe(3);

    expect(response.body.students).toHaveLength(5);
  });

  test("Should cap archived student limit at 100", async () => {
    const studentsToCreate = 25;

    for (let i = 1; i <= studentsToCreate; i++) {
      const response = await request(app)
        .post("/api/v1/students")
        .set("Authorization", `Bearer ${token}`)
        .send({
          firstName: `LimitStudent${i}`,
          lastName: "Archived",
          gender: i % 2 === 0 ? "Female" : "Male",
          dateOfBirth: `2011-07-${String((i % 28) + 1).padStart(2, "0")}`,
          admissionYear: 2025,
          currentClass: "JSS2",
          session: "2025/2026",
          parentPhone: "08012345678",
        });

      expect(response.statusCode).toBe(201);

      const createdStudentMongoId = response.body.student._id;

      expect(createdStudentMongoId).toBeDefined();

      await request(app)
        .delete(`/api/v1/students/${createdStudentMongoId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
    }

    const response = await request(app)
      .get("/api/v1/students/archived?limit=1000")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);

    expect(response.body.totalStudents).toBe(25);

    expect(response.body.limit).toBe(100);
    expect(response.body.totalPages).toBe(1);
    expect(response.body.students).toHaveLength(25);
  });

  test("Should use default pagination values for archived students", async () => {
    const studentsToCreate = 25;

    for (let i = 1; i <= studentsToCreate; i++) {
      const response = await request(app)
        .post("/api/v1/students")
        .set("Authorization", `Bearer ${token}`)
        .send({
          firstName: `DefaultStudent${i}`,
          lastName: "Archived",
          gender: i % 2 === 0 ? "Female" : "Male",
          dateOfBirth: `2010-08-${String((i % 28) + 1).padStart(2, "0")}`,
          admissionYear: 2025,
          currentClass: "JSS2",
          session: "2025/2026",
          parentPhone: "08012345678",
        });

      expect(response.statusCode).toBe(201);

      const createdStudentMongoId = response.body.student._id;

      expect(createdStudentMongoId).toBeDefined();

      await request(app)
        .delete(`/api/v1/students/${createdStudentMongoId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
    }

    const response = await request(app)
      .get("/api/v1/students/archived")
      .set("Authorization", `Bearer ${token}`);

    expect(response.statusCode).toBe(200);
    expect(response.body.success).toBe(true);

    expect(response.body.totalStudents).toBe(25);

    expect(response.body.page).toBe(1);
    expect(response.body.limit).toBe(20);
    expect(response.body.totalPages).toBe(2);

    expect(response.body.students).toHaveLength(20);
  });
});
